//! The GPU memory limit for image and video generation.
//!
//! A model that overcommits the graphics card can do worse than fail: on Linux
//! with Vulkan the driver can panic and take the display with it, and nothing
//! comes back for the out-of-memory retry in `runtime` to act on. So the offload
//! policy is picked from the model's size before the engine starts, and a model
//! that cannot fit at all is refused. The limit is the llama.cpp engine's
//! `gpu_memory_limit` setting, shared with chat models.

use super::args::Offload;
use serde_json::Value;

/// Percent of the GPU's memory a model may use when the setting is unreadable.
pub const DEFAULT_LIMIT_PCT: u64 = 85;

const MIB: u64 = 1024 * 1024;

/// Room for the compute buffers of a step on top of the weights.
const COMPUTE_RESERVE_MIB: u64 = 1024;

/// The `gpu_memory_limit` value in the llama.cpp settings file (an array of
/// `{ key, controllerProps: { value } }`), as a percent from 10 to 100.
/// Anything missing or unreadable is the default.
pub fn limit_pct_from_settings(json: &str) -> u64 {
    let value = serde_json::from_str::<Value>(json).ok().and_then(|v| {
        v.as_array()?
            .iter()
            .find(|s| s.get("key").and_then(Value::as_str) == Some("gpu_memory_limit"))?
            .get("controllerProps")?
            .get("value")
            .cloned()
    });
    let n = match value {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    match n {
        Some(n) if n.is_finite() => (n.round() as i64).clamp(10, 100) as u64,
        _ => DEFAULT_LIMIT_PCT,
    }
}

/// Graphics memory a model may take in MiB: what is free now, less the share
/// of the card above the limit.
pub fn vram_budget_mib(total_mib: u64, free_mib: u64, limit_pct: u64) -> u64 {
    let keep_free = (total_mib * (100 - limit_pct.min(100))).div_ceil(100);
    free_mib.saturating_sub(keep_free)
}

/// Sizes of a model's files in bytes, grouped by when they are on the GPU.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Weights {
    pub diffusion: u64,
    /// The text encoders together (LLM, T5, CLIP, vision projector).
    pub encoders: u64,
    pub vae: u64,
}

fn rank(o: Offload) -> u8 {
    match o {
        Offload::None => 0,
        Offload::Group => 1,
        Offload::Model => 2,
    }
}

fn mib(bytes: u64) -> u64 {
    bytes.div_ceil(MIB)
}

fn gib(mib: u64) -> String {
    format!("{:.1}", mib as f64 / 1024.0)
}

const ADVICE: &str = "Choose a smaller model, close other programs that use the GPU, or raise GPU memory limit in the llama.cpp engine settings.";

/// The offload policy a load should use: `requested`, or a lighter one when the
/// model does not fit the graphics memory the limit leaves. Everything on the
/// GPU needs the whole model there; `Group` moves one part in at a time, so the
/// largest part must fit; `Model` keeps the text encoders and VAE on the CPU,
/// so the diffusion model must. A model whose diffusion model alone does not
/// fit, or whose files do not fit that memory plus free RAM, is refused.
/// An unknown budget (no GPU reading) or a limit of 100 keeps `requested`.
pub fn plan_offload(
    name: &str,
    requested: Offload,
    weights: Weights,
    vram_budget_mib: Option<u64>,
    ram_available_mib: Option<u64>,
    limit_pct: u64,
) -> Result<Offload, String> {
    let Some(budget) = vram_budget_mib else { return Ok(requested) };
    if limit_pct >= 100 {
        return Ok(requested);
    }
    let total = mib(weights.diffusion) + mib(weights.encoders) + mib(weights.vae);
    if let Some(ram) = ram_available_mib {
        if total > budget + ram {
            return Err(format!(
                "{name} needs about {} GiB, and the {limit_pct}% GPU memory limit leaves {} GiB of graphics memory plus {} GiB of free system memory, so it was not started. {ADVICE}",
                gib(total),
                gib(budget),
                gib(ram)
            ));
        }
    }
    let largest = mib(weights.diffusion).max(mib(weights.encoders)).max(mib(weights.vae));
    let needed = if total + COMPUTE_RESERVE_MIB <= budget {
        Offload::None
    } else if largest + COMPUTE_RESERVE_MIB <= budget {
        Offload::Group
    } else if mib(weights.diffusion) + COMPUTE_RESERVE_MIB <= budget {
        Offload::Model
    } else {
        return Err(format!(
            "{name} needs about {} GiB of graphics memory for its diffusion model, and the {limit_pct}% GPU memory limit leaves {} GiB, so it was not started. {ADVICE}",
            gib(mib(weights.diffusion) + COMPUTE_RESERVE_MIB),
            gib(budget)
        ));
    };
    Ok(if rank(needed) > rank(requested) { needed } else { requested })
}

#[cfg(test)]
mod tests {
    use super::*;

    const GIB: u64 = 1024 * MIB;

    fn settings(value: &str) -> String {
        format!(r#"[{{"key":"fit","controllerProps":{{"value":true}}}},{{"key":"gpu_memory_limit","controllerProps":{{"value":{value}}}}}]"#)
    }

    #[test]
    fn the_limit_is_read_from_the_llamacpp_settings_and_defaults_to_85() {
        assert_eq!(limit_pct_from_settings(&settings("70")), 70);
        assert_eq!(limit_pct_from_settings(&settings("\"90\"")), 90);
        assert_eq!(limit_pct_from_settings(&settings("150")), 100);
        assert_eq!(limit_pct_from_settings(&settings("0")), 10);
        assert_eq!(limit_pct_from_settings(&settings("\"\"")), 85);
        assert_eq!(limit_pct_from_settings("[]"), 85);
        assert_eq!(limit_pct_from_settings("not json"), 85);
    }

    #[test]
    fn the_budget_is_free_memory_less_the_share_above_the_limit() {
        // 15% of 12 GiB is 1844 MiB (rounded up).
        assert_eq!(vram_budget_mib(12288, 11800, 85), 9956);
        assert_eq!(vram_budget_mib(12288, 1000, 85), 0);
        assert_eq!(vram_budget_mib(12288, 11800, 100), 11800);
    }

    // FLUX.2 klein 9B: about 9.5 GiB of diffusion model, an 8 GiB text encoder.
    const KLEIN: Weights = Weights { diffusion: 9 * GIB + GIB / 2, encoders: 8 * GIB, vae: GIB / 4 };

    #[test]
    fn a_model_that_fits_keeps_the_requested_policy() {
        let small = Weights { diffusion: 3 * GIB, encoders: 2 * GIB, vae: GIB / 4 };
        assert_eq!(plan_offload("m", Offload::None, small, Some(9956), Some(8192), 85), Ok(Offload::None));
        // A lighter policy the caller asked for is never made heavier.
        assert_eq!(plan_offload("m", Offload::Model, small, Some(9956), Some(8192), 85), Ok(Offload::Model));
    }

    #[test]
    fn a_model_over_the_budget_moves_its_weights_to_ram_before_it_starts() {
        // 24 GiB card, partly taken: the whole model does not fit, its largest part does.
        assert_eq!(
            plan_offload("klein", Offload::None, KLEIN, Some(vram_budget_mib(24576, 22000, 85)), Some(16384), 85),
            Ok(Offload::Group)
        );
        // A text encoder larger than the diffusion model: only the diffusion
        // model fits, so the encoders run on the CPU.
        let big_encoder = Weights { diffusion: 6 * GIB, encoders: 8 * GIB, vae: GIB / 4 };
        assert_eq!(plan_offload("m", Offload::None, big_encoder, Some(7500), Some(16384), 85), Ok(Offload::Model));
    }

    #[test]
    fn a_model_whose_diffusion_model_does_not_fit_is_refused() {
        let err = plan_offload("FLUX.2 klein 9B", Offload::None, KLEIN, Some(vram_budget_mib(12288, 11800, 85)), Some(32768), 85)
            .unwrap_err();
        assert!(err.contains("FLUX.2 klein 9B"), "{err}");
        assert!(err.contains("85% GPU memory limit"), "{err}");
    }

    #[test]
    fn a_model_larger_than_the_budget_plus_free_ram_is_refused() {
        let err = plan_offload("klein", Offload::None, KLEIN, Some(10900), Some(4096), 85).unwrap_err();
        assert!(err.contains("free system memory"), "{err}");
    }

    #[test]
    fn no_reading_or_no_limit_keeps_the_requested_policy() {
        assert_eq!(plan_offload("klein", Offload::None, KLEIN, None, Some(1024), 85), Ok(Offload::None));
        assert_eq!(plan_offload("klein", Offload::None, KLEIN, Some(4000), Some(1024), 100), Ok(Offload::None));
    }
}
