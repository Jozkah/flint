//! How many threads the engine should start where it may not use the whole
//! machine.

use std::collections::HashSet;
use std::path::Path;

/// Read by `our_defaults` in the shim. Unset leaves the count to llama.cpp.
pub const THREADS_ENV: &str = "FLINT_ENGINE_THREADS";

/// The threads to start in a container, an LXC guest or under `taskset`.
///
/// llama.cpp starts one per physical core and counts those of the whole
/// machine, also where this process may run on a few of them. The rest then
/// wait for each other: 36 threads on 6 cores took over 100 s for a prompt
/// that takes 9 s with 6. `None` when nothing holds the process back.
pub fn threads_if_confined() -> Option<usize> {
    let usable = std::thread::available_parallelism().ok()?.get();
    (usable < physical_cores(Path::new("/sys/devices/system/cpu"))).then_some(usable)
}

/// The machine's physical cores, counted as llama.cpp does; 0 where `/sys`
/// does not say.
fn physical_cores(cpus: &Path) -> usize {
    (0..)
        .map_while(|n| {
            std::fs::read_to_string(cpus.join(format!("cpu{n}/topology/thread_siblings"))).ok()
        })
        .collect::<HashSet<_>>()
        .len()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn two_threads_of_one_core_count_once() {
        let dir = tempfile::tempdir().unwrap();
        for (cpu, siblings) in ["05", "0a", "05", "0a"].iter().enumerate() {
            let topology = dir.path().join(format!("cpu{cpu}/topology"));
            std::fs::create_dir_all(&topology).unwrap();
            std::fs::write(topology.join("thread_siblings"), siblings).unwrap();
        }
        assert_eq!(physical_cores(dir.path()), 2);
        assert_eq!(physical_cores(&dir.path().join("missing")), 0);
    }
}
