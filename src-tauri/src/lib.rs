// The headless `jan` CLI and the desktop app are mutually exclusive builds: the
// `cli` feature gates off every Tauri-dependent module, so pairing it with the
// Tauri stack leaves the desktop entry points without their subsystems. Note
// that `--features cli` alone still implies `default` (and therefore
// `desktop`); the CLI must be built with `--no-default-features`.
#[cfg(all(feature = "cli", feature = "tauri-app"))]
compile_error!(
    "features `cli` and `tauri-app`/`desktop` are mutually exclusive; \
     build the CLI with `cargo build --no-default-features --features cli --bin jan`"
);

pub mod core;

#[cfg(all(test, feature = "tauri-app"))]
mod app_acl_tests;

#[cfg(not(feature = "cli"))]
use core::{
    app::commands::get_jan_data_folder_path,
    mcp::models::McpSettings,
    setup::{self, setup_mcp},
    state::AppState,
};
#[cfg(not(feature = "cli"))]
use jan_utils::generate_app_token;
#[cfg(not(feature = "cli"))]
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};
#[cfg(not(feature = "cli"))]
use tauri::{Emitter, Manager, RunEvent};
#[cfg(not(feature = "cli"))]
use tauri_plugin_store::StoreExt;
#[cfg(not(feature = "cli"))]
use tokio::sync::Mutex;

#[cfg(not(feature = "cli"))]
macro_rules! invoke_commands_with_extras {
    ($($extra:path),* $(,)?) => {
        tauri::generate_handler![
        // FS commands - Deperecate soon
        core::model_scan::scan_local_models,
        core::diffusion::commands::diffusion_status,
        core::diffusion::commands::diffusion_install_engine,
        core::diffusion::commands::diffusion_download_model,
        core::diffusion::commands::diffusion_load,
        core::diffusion::commands::diffusion_unload,
        core::diffusion::commands::diffusion_generate_image,
        core::diffusion::commands::diffusion_generate_video,
        core::diffusion::commands::diffusion_list_loras,
        core::diffusion::commands::diffusion_import_lora,
        core::diffusion::commands::diffusion_cancel,
        core::diffusion::commands::diffusion_gallery,
        core::diffusion::commands::diffusion_delete,
        core::diffusion::commands::diffusion_media,
        core::diffusion::commands::diffusion_open_external,
        core::diffusion::commands::diffusion_download_upscaler,
        core::diffusion::commands::diffusion_upscale,
        core::diffusion::commands::diffusion_save_copy,
        core::diffusion::commands::diffusion_save_external_images,
        core::diffusion::commands::diffusion_families,
        core::diffusion::commands::diffusion_guess_family,
        core::diffusion::commands::diffusion_add_custom_model,
        core::diffusion::commands::diffusion_add_local_model,
        core::diffusion::commands::diffusion_remove_custom_model,
        core::filesystem::asset_scope::allow_asset_path,
        core::filesystem::commands::join_path,
        // Saving files dropped onto the chat as attachments
        core::attachments::commands::save_attachment_file,
        core::attachments::commands::save_attachment_bytes,
        core::filesystem::commands::mkdir,
        core::filesystem::commands::exists_sync,
        core::filesystem::commands::readdir_sync,
        core::filesystem::commands::read_file_sync,
        core::filesystem::commands::rm,
        core::filesystem::commands::mv,
        core::filesystem::commands::file_stat,
        core::filesystem::commands::write_file_sync,
        core::filesystem::commands::write_yaml,
        core::filesystem::commands::read_yaml,
        core::filesystem::commands::decompress,
        core::filesystem::commands::open_dialog,
        core::filesystem::commands::save_dialog,
        core::filesystem::export_file::export_save_file,
        core::filesystem::settings_backup::settings_backup_save,
        core::filesystem::settings_backup::settings_backup_load,
        core::filesystem::settings_backup::settings_backup_store_provider_keys,
        core::filesystem::data_backup::data_backup_save,
        core::filesystem::data_backup::data_backup_load,
        core::filesystem::data_backup::data_backup_apply,
        core::filesystem::data_backup::data_backup_discard,
        core::filesystem::group_folders::inspect_group_folders,
        core::filesystem::session_path::open_session_path,
        // App configuration commands
        core::app::commands::get_app_configurations,
        core::app::commands::get_user_home_path,
        core::app::commands::update_app_configuration,
        core::app::commands::get_jan_data_folder_path,
        core::app::commands::get_configuration_file_path,
        core::app::commands::default_data_folder_path,
        core::app::commands::change_app_data_folder,
        core::app::commands::app_token,
        // JAN -> Flint first-launch data migration
        core::migration::commands::migration_detect,
        core::migration::commands::migration_plan,
        core::migration::commands::migration_execute,
        core::migration::commands::migration_status,
        core::migration::commands::migration_rollback,
        core::migration::commands::migration_dismiss,
        // Backend-owned settings store (webview zustand persistence)
        core::app::settings_store::settings_get,
        core::app::settings_store::settings_set,
        core::app::settings_store::settings_remove,
        core::app::settings_store::take_settings_recovery_notice,
        core::server::bedrock::bedrock_sign,
        core::server::bedrock::bedrock_credential_status,
        core::server::bedrock::bedrock_set_credential,
        core::server::provider_secrets::set_secret,
        core::server::provider_secrets::get_secret,
        // System commands
        core::system::commands::relaunch,
        core::system::shutdown::shutdown_for_update,
        core::system::commands::open_app_directory,
        core::system::host_open::open_external_url,
        core::system::commands::factory_reset,
        core::system::commands::take_pending_webdata_reset,
        core::system::commands::take_factory_reset_report,
        core::system::commands::take_previous_run_notice,
        core::system::commands::read_logs,
        core::system::commands::read_logs_since,
        core::system::commands::export_redacted_logs,
        core::system::commands::export_diagnostic_bundle,
        core::system::commands::launch_claude_code_with_config,
        core::system::commands::check_jan_cli_installed,
        core::system::commands::install_jan_cli,
        core::system::commands::uninstall_jan_cli,
        core::system::commands::clear_claude_code_env,
        core::system::commands::detect_claude_code_overrides,
        core::usage_import::commands::usage_import_roots,
        core::usage_import::commands::usage_import_scan,
        core::usage_import::commands::usage_import_report,
        core::usage_import::commands::usage_import_forget,
        // Server commands
        core::server::commands::start_server,
        core::server::commands::stop_server,
        core::server::commands::get_server_status,
        core::server::commands::get_usage_ceilings,
        core::server::commands::set_usage_ceilings,
        core::server::commands::set_server_run_in_background,
        core::server::commands::set_close_to_tray,
        core::huggingface::set_download_speed_limit,
        core::huggingface::get_hf_endpoint_setting,
        core::huggingface::set_hf_endpoint_setting,
        // Agent commands
        core::agent::commands::agent_emergency_stop,
        core::agent::commands::get_usage_attribution,
        core::agent::trust_commands::folder_trust_status,
        core::agent::trust_commands::folder_trust_grant,
        core::agent::trust_commands::folder_trust_revoke,
        core::agent::trust_commands::folder_trust_list,
        core::agent::trust_commands::agent_hooks_report,
        core::agent::trust_commands::folder_trust_grandfather,
        core::agent::commands::get_compaction_policy,
        core::agent::commands::get_attribution_settings,
        core::agent::commands::set_attribution_settings,
        core::agent::commands::get_user_line_setting,
        core::agent::commands::set_user_line_setting,
        core::agent::commands::get_computer_exclusions,
        core::agent::commands::set_computer_exclusions,
        core::agent::commands::capture_desktop_preview,
        core::agent::commands::list_open_apps,
        core::agent::commands::attribute_git_call,
        core::agent::commands::set_compaction_policy,
        // One provider transport: every OpenAI-compatible request resolves
        // and dials through here, so there is one address-selection rule.
        core::net::commands::provider_http_request,
        core::net::commands::provider_http_stream,
        core::net::commands::provider_http_cancel,
        core::net::commands::provider_endpoint_diagnostics,
        core::net::commands::provider_endpoint_refresh,
        core::net::commands::network_ca_status,
        core::net::commands::network_ca_check,
        core::agent::commands::agent_prompt_snapshots,
        core::agent::commands::agent_prompt_snapshots_delete,
        core::agent::commands::agent_worktree_export,
        core::agent::commands::agent_events_record,
        core::agent::commands::agent_events_list,
        core::agent::commands::agent_events_export,
        core::agent::commands::agent_events_export_cancel,
        core::agent::commands::agent_events_inspect,
        core::agent::commands::agent_events_runs,
        core::agent::commands::agent_events_run,
        core::agent::commands::agent_bundle_import,
        core::agent::commands::agent_bundle_import_cancel,
        core::agent::commands::agent_bundle_imports_list,
        core::agent::commands::agent_bundle_apply,
        core::agent::commands::agent_bundle_abandon,
        core::agent::commands::agent_sandbox_apply_file,
        core::agent::commands::agent_sandbox_apply_probe,
        core::agent::commands::agent_sandbox_copies,
        core::agent::commands::agent_sandbox_apply_hunk,
        core::agent::commands::agent_replay_begin,
        core::agent::commands::agent_context_breakdown,
        core::agent::commands::agent_background_jobs,
        core::agent::commands::agent_job_output,
        core::agent::commands::agent_job_cancel,
        core::agent::commands::agent_run_tree,
        core::agent::commands::agent_replay_plan,
        core::agent::commands::agent_replay_recorded,
        core::agent::commands::agent_replay_run_begin,
        core::agent::commands::agent_replay_run_settle,
        core::agent::commands::agent_replay_settle,
        core::agent::commands::agent_replays_list,
        core::agent::commands::tool_activity_record,
        core::agent::commands::tool_activity_items,
        core::agent::commands::tool_activity_diff,
        core::agent::commands::audit_export,
        core::agent::commands::payload_usage_record,
        core::agent::commands::payload_usage_lookup,
        core::agent::commands::utility_agent_record,
        core::agent::commands::agent_review_prepare,
        core::agent::commands::agent_review_parse,
        core::agent::commands::agent_review_verify_prompt,
        core::agent::commands::agent_review_verdict,
        core::agent::commands::agent_review_rank,
        core::agent::commands::agent_review_fix_task,
        core::agent::commands::session_export_save,
        core::agent::commands::session_import_open,
        core::agent::commands::session_handoff_save,
        core::agent::commands::session_folder_identity,
        core::agent::commands::utility_agent_lookup,
        core::agent::commands::project_tooling,
        core::agent::commands::agent_skill_list,
        core::agent::commands::agent_skill_read,
        core::agent::commands::agent_skill_write,
        core::agent::commands::agent_skill_delete,
        core::agent::commands::agent_skill_hub_list,
        core::agent::commands::agent_skill_hub_import,
        core::agent::commands::agent_skill_enabled_get,
        core::agent::commands::agent_skill_enabled_set,
        core::agent::cc_import::agent_cc_scan,
        core::agent::cc_hooks::run_cc_context_hooks,
        core::agent::cc_import::agent_cc_import,
        core::agent::commands::agent_plugin_list,
        core::agent::commands::agent_plugin_details,
        core::agent::commands::agent_plugin_sources,
        core::agent::commands::agent_plugin_install,
        core::agent::commands::agent_plugin_install_cancel,
        core::agent::commands::agent_plugin_update,
        core::agent::commands::agent_plugin_set_enabled,
        core::agent::commands::agent_plugin_remove,
        core::agent::commands::agent_plugin_search,
        core::agent::commands::agent_resolve_extensions,
        core::agent::commands::agent_slash_catalog,
        core::agent::commands::agent_slash_invoke_skill,
        core::agent::commands::agent_extensions_matrix_get,
        core::agent::commands::agent_extensions_matrix_set,
        core::agent::commands::agent_extensions_matrix_set_item,
        core::agent::commands::agent_projects_list,
        core::agent::commands::agent_policy_rule_warnings,
        core::agent::commands::agent_projects_register,
        core::agent::commands::agent_git_branch,
        core::agent::github_pr::agent_pr_status,
        core::agent::github_pr::agent_pr_check_log,
        core::browser_verify::commands::browser_verify_detect,
        core::browser_verify::commands::browser_verify_run,
        core::browser_verify::commands::browser_verify_cancel,
        core::browser_verify::commands::browser_verify_set_browser,
        core::browser_verify::commands::browser_tool_watch,
        core::browser_verify::commands::browser_tool_describe,
        core::browser_verify::commands::browser_tool_close,
        core::browser_verify::commands::browser_tool_control,
        core::browser_verify::commands::browser_tool_input,
        core::browser_verify::commands::browser_tool_act,
        core::browser_verify::commands::browser_tool_turn,
        core::jev::commands::jev_key_set,
        core::jev::commands::jev_key_clear,
        core::jev::commands::jev_status,
        core::jev::commands::jev_receipts,
        core::jev::commands::jev_suggest_skill,
        core::jev::commands::jev_suggest_model,
        core::jev::commands::jev_rerank,
        core::agent::commands::agent_worktree_ensure,
        core::agent::commands::agent_worktree_branch_name,
        core::agent::commands::agent_worktree_state,
        core::agent::commands::agent_worktree_resume,
        core::agent::commands::agent_worktree_discard,
        core::agent::commands::agent_worktree_pending,
        core::agent::commands::agent_destructive_reason,
        core::agent::commands::agent_desktop_bridge,
        core::agent::commands::agent_worktree_list,
        core::agent::commands::agent_worktree_optimize,
        core::agent::commands::agent_is_git_repo,
        core::agent::commands::agent_worktree_merge,
        core::agent::commands::agent_worktree_unmerged,
        core::agent::commands::agent_worktree_rename,
        core::agent::commands::agent_copy_create,
        core::agent::commands::agent_copy_changes,
        core::agent::commands::agent_copy_file_pair,
        core::agent::commands::agent_copy_apply,
        core::agent::commands::agent_copy_discard,
        core::agent::commands::agent_proposal_from_worktree,
        core::agent::commands::agent_proposal_list,
        core::agent::commands::agent_proposal_apply,
        core::agent::commands::agent_proposal_reject,
        core::agent::commands::agent_team_child_begin,
        core::agent::commands::agent_team_child_settle,
        core::agent::commands::agent_team_children_list,
        core::agent::commands::agent_team_child_propose,
        core::agent::commands::agent_campaign_create,
        core::agent::commands::agent_campaign_get,
        core::agent::commands::agent_campaign_list,
        core::agent::commands::agent_campaign_skipped,
        core::agent::commands::agent_campaign_list_with_skipped,
        core::agent::commands::agent_campaign_window_loaded,
        core::agent::commands::agent_campaign_transition,
        core::agent::commands::agent_campaign_task_settle,
        core::agent::commands::agent_campaign_cancel,
        core::agent::commands::agent_campaign_delete,
        core::agent::commands::agent_campaign_decisions_append,
        core::agent::commands::agent_campaign_context,
        core::agent::commands::agent_campaign_events,
        core::agent::commands::agent_campaign_notified,
        core::agent::commands::agent_campaign_verify_prepare,
        core::agent::commands::agent_campaign_verify_finish,
        core::agent::commands::agent_campaign_merge_task,
        core::agent::commands::agent_campaign_integrate,
        core::agent::commands::agent_campaign_gate_plan,
        core::agent::commands::agent_campaign_task_diff,
        core::agent::commands::agent_campaign_finalize,
        core::agent::commands::agent_campaign_refresh,
        core::agent::commands::agent_campaign_orphans,
        core::agent::commands::agent_campaign_plan_update,
        core::agent::commands::agent_campaign_gate_repair,
        core::agent::commands::agent_campaign_retry_gate,
        core::agent::commands::agent_campaign_propose_unchecked,
        core::agent::commands::agent_campaign_skip_task,
        core::agent::commands::agent_campaign_next_actions,
        core::agent::commands::agent_campaign_resolve,
        core::agent::commands::agent_campaign_diff,
        core::agent::commands::agent_campaign_claim_notice,
        core::agent::commands::agent_worktree_commit_pending,
        core::agent::commands::agent_checkpoint_capture,
        core::agent::commands::agent_checkpoint_plan,
        core::agent::commands::agent_checkpoint_preview_diff,
        core::agent::commands::agent_checkpoint_restore,
        core::agent::commands::agent_checkpoint_forget,
        core::agent::commands::agent_approval_scope_options,
        core::agent::commands::agent_approval_rule_check,
        core::agent::commands::agent_approval_rule_add,
        core::agent::commands::agent_approval_rules_list,
        core::agent::commands::agent_approval_rule_revoke,
        core::agent::commands::agent_deferred_list,
        core::agent::commands::agent_deferred_answer,
        core::agent::commands::agent_deferred_discard,
        core::agent::commands::agent_git_status,
        core::agent::commands::agent_git_file_diff,
        core::agent::commands::agent_git_head_file,
        core::agent::commands::agent_git_blame,
        core::agent::commands::agent_git_pr_for_commit,
        core::agent::commands::agent_subagent_list,
        core::agent::commands::agent_subagent_memory_load,
        core::agent::commands::agent_subagent_memory_write,
        core::agent::commands::consolidate_memory,
        // Remote provider commands
        core::server::remote_provider_commands::register_provider_config,
        core::server::remote_provider_commands::unregister_provider_config,
        core::server::remote_provider_commands::delete_provider_keys,
        core::server::remote_provider_commands::set_model_param_defaults,
        core::server::remote_provider_commands::get_provider_config,
        core::server::remote_provider_commands::get_provider_keys,
        core::cli_bridge::commands::cli_bridge_status,
        core::cli_bridge::commands::cli_bridge_connect,
        core::server::remote_provider_commands::has_provider_keys,
        core::server::remote_provider_commands::export_provider_keys_for_backup,
        core::server::remote_provider_commands::list_provider_configs,
        core::server::remote_provider_commands::register_secret_values,
        core::server::remote_provider_commands::set_provider_tls_trust,
        // MCP commands
        core::mcp::commands::get_tools,
        core::mcp::commands::get_tools_for_servers,
        core::mcp::commands::get_mcp_session_placeholders,
        core::mcp::commands::get_server_summaries,
        core::mcp::commands::call_tool,
        core::mcp::commands::get_mcp_budget_report,
        core::mcp::commands::mcp_trusted_servers,
        core::mcp::commands::mcp_trust_report,
        core::mcp::commands::mcp_server_fingerprints,
        core::mcp::commands::mcp_trust_server,
        core::mcp::commands::mcp_revoke_server,
        core::mcp::commands::mcp_forget_server,
        core::mcp::commands::mcp_allow_once,
        core::mcp::elicitation::mcp_elicitation_ready,
        core::mcp::elicitation::mcp_elicitation_respond,
        core::mcp::commands::cancel_tool_call,
        core::mcp::commands::restart_mcp_servers,
        core::mcp::commands::get_connected_servers,
        core::mcp::commands::save_mcp_configs,
        core::mcp::commands::rename_mcp_server,
        core::mcp::commands::get_mcp_configs,
        core::mcp::commands::activate_mcp_server,
        core::mcp::commands::deactivate_mcp_server,
        core::mcp::commands::start_mcp_server_now,
        core::mcp::commands::stop_mcp_server_now,
        core::mcp::commands::get_mcp_server_statuses,
        core::mcp::commands::get_mcp_auth_status,
        core::mcp::commands::get_mcp_server_log,
        core::mcp::commands::list_mcp_prompts,
        core::mcp::commands::get_mcp_prompt,
        core::mcp::commands::authorize_mcp_server,
        core::mcp::commands::clear_mcp_auth,
        core::mcp::commands::check_jan_browser_extension_connected,
        // Threads
        core::threads::commands::list_threads,
        core::threads::commands::list_thread_summaries,
        core::threads::commands::create_thread,
        core::threads::commands::modify_thread,
        core::threads::commands::delete_thread,
        core::threads::commands::delete_thread_permanently,
        core::threads::commands::list_messages,
        core::threads::commands::search_messages,
        core::threads::commands::create_message,
        core::threads::commands::modify_message,
        core::threads::commands::delete_message,
        core::threads::commands::get_thread_assistant,
        core::threads::commands::create_thread_assistant,
        core::threads::commands::modify_thread_assistant,
        // Guest links (owner side)
        core::guest::commands::guest_share_settings_get,
        core::guest::commands::guest_share_settings_set,
        core::guest::commands::guest_share_create,
        core::guest::commands::guest_share_list,
        core::guest::commands::guest_share_stop,
        core::guest::commands::guest_share_extend,
        core::guest::commands::guest_share_pending,
        core::guest::commands::guest_share_resolve,
        // Discussion rooms
        core::rooms::commands::rooms_list,
        core::rooms::commands::room_get,
        core::rooms::commands::room_save,
        core::rooms::commands::room_append,
        core::rooms::commands::room_delete,
        core::rooms::commands::room_delete_permanently,
        core::rooms::commands::room_clear_journal,
        core::rooms::commands::room_workspace_ensure,
        core::rooms::commands::room_workspace_changes,
        core::rooms::commands::room_workspace_mark_turn,
        core::rooms::commands::room_workspace_patch,
        core::rooms::commands::room_workspace_reset,
        core::rooms::commands::room_workspace_apply,
        core::rooms::commands::room_workspace_apply_preview,
        core::rooms::commands::room_workspace_undo_apply,
        core::rooms::commands::room_workspace_remove,
        // Archive (delete moves here first)
        core::archive::commands::archive_list,
        core::archive::commands::archive_disk_usage,
        core::archive::commands::archive_put,
        core::archive::commands::archive_preview,
        core::archive::commands::archive_restore,
        core::archive::commands::archive_purge,
        core::archive::commands::archive_empty,
        core::archive::commands::archive_get_settings,
        core::archive::commands::archive_set_settings,
        // Scheduled tasks
        core::schedule::commands::schedules_list,
        core::schedule::commands::schedule_save,
        core::schedule::commands::schedule_delete,
        core::schedule::commands::schedule_set_enabled,
        core::schedule::commands::schedule_run_now,
        core::schedule::commands::schedule_rotate_webhook,
        core::schedule::commands::schedule_runs,
        core::schedule::commands::schedule_cancel_run,
        core::schedule::commands::schedule_preview,
        core::schedule::commands::schedule_to_cron,
        core::schedule::commands::schedule_time_zones,
        core::schedule::commands::schedule_tools,
        core::autostart::autostart_get,
        core::autostart::autostart_set,
        core::keep_awake::set_keep_awake,
        core::schedule::commands::schedule_os_status,
        core::schedule::commands::schedule_os_enable,
        core::schedule::commands::schedule_os_disable,
        core::preview::preview_register,
        core::preview::preview_release,
        // Native web preview (child webview)
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_create,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_navigate,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_back,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_forward,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_reload,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_set_bounds,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_show,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_hide,
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        core::web_preview::web_preview_close,
        // App lifecycle
        confirm_exit,
        cancel_exit,
        // Theme
        core::setup::get_system_theme,
        core::setup::set_gtk_prefer_dark,
        core::setup::set_titlebar_colors,
        core::setup::get_titlebar_layout,
        $(
            $extra,
        )*
    ]
    };
}

#[cfg(not(feature = "cli"))]
static SHUTTING_DOWN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// Mark the app as exiting so the exit handlers let it go without a graceful
/// engine stop (factory reset restarts right after its own cleanup).
#[cfg(not(feature = "cli"))]
pub(crate) fn mark_shutting_down() {
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
}
/// Set once the webview has flushed its deferred writes for this close, so the
/// close that follows goes through.
#[cfg(not(feature = "cli"))]
static CLOSE_FLUSHED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
#[cfg(not(feature = "cli"))]
static GRACEFUL_IN_PROGRESS: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);
#[cfg(not(feature = "cli"))]
static BUSY_MODELS: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());
/// Set by `cancel_exit` when the user declines to quit from the busy-on-exit
/// dialog; the graceful-exit loop takes it and stops instead of quitting as
/// soon as the model goes idle.
#[cfg(not(feature = "cli"))]
static EXIT_CANCELLED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// How long the startup housekeeping (archive expiry, request-log compaction,
/// orphan-engine sweep) waits, so it does not compete with the launch itself
/// for a slow disk.
#[cfg(not(feature = "cli"))]
const STARTUP_SWEEP_DELAY: std::time::Duration = std::time::Duration::from_secs(60);

/// Whether the pending exit was cancelled, clearing the request.
#[cfg(not(feature = "cli"))]
fn take_exit_cancelled() -> bool {
    EXIT_CANCELLED.swap(false, std::sync::atomic::Ordering::SeqCst)
}

/// The user clicked Cancel on the busy-on-exit dialog: keep the app running.
#[cfg(not(feature = "cli"))]
#[tauri::command]
fn cancel_exit() {
    EXIT_CANCELLED.store(true, std::sync::atomic::Ordering::SeqCst);
}

#[cfg(all(test, not(feature = "cli")))]
mod exit_cancel_tests {
    use super::*;

    #[test]
    fn cancel_is_seen_once_by_the_exit_loop() {
        assert!(!take_exit_cancelled());
        cancel_exit();
        assert!(take_exit_cancelled(), "the loop must see the cancel");
        assert!(!take_exit_cancelled(), "and consume it");
    }
}

#[cfg(not(feature = "cli"))]
#[tauri::command]
async fn confirm_exit<R: tauri::Runtime>(app_handle: tauri::AppHandle<R>) {
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
    tokio::spawn(async move {
        // #79: std::process::exit skips RunEvent::Exit, so reap agent process
        // trees and MCP servers here first or they outlive the app.
        let state = app_handle.state::<AppState>();
        force_quit_cleanup(
            tauri_plugin_agent_tools::tools::proc::kill_all,
            crate::core::mcp::helpers::background_cleanup_mcp_servers(&app_handle, &state),
            std::time::Duration::from_secs(5),
        )
        .await;
        #[cfg(not(any(target_os = "android", target_os = "ios")))]
        if tokio::time::timeout(std::time::Duration::from_secs(5), core::acp_client::session::close_all())
            .await
            .is_err()
        {
            log::warn!("ACP agents did not stop within 5 seconds of a force quit");
        }
        // exit(0) skips RunEvent::Exit, which is where a loaded model's
        // engine worker was stopped; bounded so a stuck engine cannot hold
        // the quit.
        if tokio::time::timeout(
            std::time::Duration::from_secs(5),
            core::system::shutdown::stop_engines(&app_handle),
        )
        .await
        .is_err()
        {
            log::warn!("engines did not stop within 5 seconds of a force quit");
        }
        core::app::settings_store::flush_settings();
        // #168: the migration reuse lock is otherwise only released in
        // RunEvent::Exit, which exit(0) skips; a force quit left the profile
        // refused as "held" for hours.
        core::migration::lock::release_session_locks();
        // exit(0) also skips the clean-exit mark, so the next start would log
        // "previous run did not shut down cleanly" for a normal quit.
        core::crash_trace::mark_clean_exit(&get_jan_data_folder_path(app_handle.clone()));
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        std::process::exit(0);
    });
}

/// The cleanup a force quit owes before `std::process::exit` (#79): kill the
/// agent process trees, then stop MCP servers, bounded by `limit` so a stuck
/// server cannot keep the app from quitting.
#[cfg(not(feature = "cli"))]
async fn force_quit_cleanup<F: std::future::Future>(
    kill_agent_processes: impl FnOnce(),
    stop_mcp_servers: F,
    limit: std::time::Duration,
) {
    kill_agent_processes();
    if tokio::time::timeout(limit, stop_mcp_servers).await.is_err() {
        log::warn!("MCP cleanup timed out during force quit");
    }
}

#[cfg(all(test, not(feature = "cli")))]
mod force_quit_tests {
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::time::Duration;

    #[tokio::test]
    async fn a_force_quit_kills_agent_processes_and_stops_mcp_servers() {
        let killed = Arc::new(AtomicBool::new(false));
        let stopped = Arc::new(AtomicBool::new(false));
        let (k, s) = (killed.clone(), stopped.clone());
        super::force_quit_cleanup(
            move || k.store(true, Ordering::SeqCst),
            async move { s.store(true, Ordering::SeqCst) },
            Duration::from_secs(5),
        )
        .await;
        assert!(killed.load(Ordering::SeqCst));
        assert!(stopped.load(Ordering::SeqCst));
    }

    #[tokio::test]
    async fn a_stuck_mcp_server_cannot_block_the_force_quit() {
        let started = std::time::Instant::now();
        super::force_quit_cleanup(
            || {},
            std::future::pending::<()>(),
            Duration::from_millis(100),
        )
        .await;
        assert!(started.elapsed() < Duration::from_secs(2));
    }
}

#[cfg(not(feature = "cli"))]
/// Whether a llama.cpp engine worker is up, so the exit path knows whether it
/// owes the user a graceful shutdown.
///
/// `try_lock` rather than a blocking lock: this runs on the event loop. A held
/// lock means a start or stop is in flight, which counts as running -- the
/// graceful path is the safe answer when the state cannot be read.
fn is_llamacpp_engine_running<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    use tauri::Manager;
    app.try_state::<std::sync::Arc<tauri_plugin_llamacpp::LlamacppState>>()
        .map(|s| match s.engine.try_lock() {
            Ok(guard) => guard.is_some(),
            Err(_) => true,
        })
        .unwrap_or(false)
}

#[cfg(all(not(feature = "cli"), not(target_os = "macos")))]
fn is_proxy_server_running<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> bool {
    use tauri::Manager;
    app.try_state::<AppState>()
        .and_then(|s| s.server_handle.try_lock().ok().map(|g| g.is_some()))
        .unwrap_or(false)
}

/// What to do after a web-process crash, given recent crash times.
#[allow(dead_code)]
#[derive(Debug, PartialEq, Eq)]
enum CrashAction {
    Reload,
    ReloadSafeEmoji,
    GiveUp,
}

/// Records a crash at `now` and decides: plain reload for the first, safe-emoji
/// mode (no COLRv1 colour glyphs) once it repeats within 60 s, stop after that
/// fails too so the app never loops forever.
#[allow(dead_code)]
fn crash_action(history: &mut Vec<std::time::Instant>, now: std::time::Instant) -> CrashAction {
    let window = std::time::Duration::from_secs(60);
    history.retain(|t| now.duration_since(*t) < window);
    history.push(now);
    match history.len() {
        0..=2 => CrashAction::Reload,
        3 => CrashAction::ReloadSafeEmoji,
        4 => CrashAction::Reload,
        _ => CrashAction::GiveUp,
    }
}

#[cfg(test)]
mod crash_action_tests {
    use super::*;
    use std::time::{Duration, Instant};

    #[test]
    fn escalates_then_gives_up() {
        let t0 = Instant::now();
        let mut h = Vec::new();
        let a: Vec<_> = (0..6).map(|i| crash_action(&mut h, t0 + Duration::from_secs(i * 10))).collect();
        assert_eq!(a[0], CrashAction::Reload);
        assert_eq!(a[2], CrashAction::ReloadSafeEmoji);
        assert_eq!(a[4], CrashAction::GiveUp);
    }

    #[test]
    fn old_crashes_expire() {
        let t0 = Instant::now();
        let mut h = Vec::new();
        crash_action(&mut h, t0);
        crash_action(&mut h, t0);
        assert_eq!(crash_action(&mut h, t0 + Duration::from_secs(120)), CrashAction::Reload);
    }
}

/// Reload the page when WebKitGTK's web process dies. Without this the window
/// stays flat grey (GTK's background) with the app still running.
#[cfg(all(not(feature = "cli"), target_os = "linux"))]
fn reload_on_web_process_crash(window: &tauri::WebviewWindow) {
    window
        .with_webview(|webview| {
            use webkit2gtk::{WebProcessTerminationReason as Reason, WebViewExt};
            let crashes = std::sync::Mutex::new(Vec::<std::time::Instant>::new());
            webview.inner().connect_web_process_terminated(move |view, reason| {
                log::error!("web process terminated ({reason:?})");
                if !matches!(reason, Reason::Crashed | Reason::ExceededMemoryLimit) {
                    return;
                }
                let action = {
                    let mut c = crashes.lock().unwrap_or_else(|e| e.into_inner());
                    crash_action(&mut c, std::time::Instant::now())
                };
                match action {
                    CrashAction::Reload => view.reload(),
                    CrashAction::ReloadSafeEmoji => {
                        log::warn!("web process crashing repeatedly: reloading with safe-emoji mode");
                        view.run_javascript(
                            "try{localStorage.setItem('flint-safe-emoji','1')}catch(e){}",
                            None::<&gtk::gio::Cancellable>,
                            |_| {},
                        );
                        view.reload();
                    }
                    CrashAction::GiveUp => {
                        log::error!("web process keeps crashing even in safe-emoji mode; not reloading");
                    }
                }
            });
        })
        .unwrap_or_else(|e| log::warn!("could not watch the web process: {e}"));
}

/// What to do about a page whose process died just now.
#[cfg(all(not(feature = "cli"), any(windows, target_os = "macos")))]
fn page_died(crashes: &std::sync::Mutex<Vec<std::time::Instant>>) -> CrashAction {
    let mut crashes = crashes.lock().unwrap_or_else(|e| e.into_inner());
    let action = crash_action(&mut crashes, std::time::Instant::now());
    if action == CrashAction::GiveUp {
        log::error!("the page keeps dying; not reloading");
    }
    action
}

/// The same where the page runs in WebView2: a page that had run out of memory
/// left a dead window, with every chat and run in it, until Flint was closed.
/// Loaded again it offers to go on with what was cut off.
#[cfg(all(not(feature = "cli"), windows))]
fn reload_on_web_process_crash(window: &tauri::WebviewWindow) {
    window
        .with_webview(|webview| {
            use webview2_com::Microsoft::Web::WebView2::Win32::{
                COREWEBVIEW2_PROCESS_FAILED_KIND, COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED,
            };
            use webview2_com::ProcessFailedEventHandler;
            let crashes = std::sync::Mutex::new(Vec::new());
            let handler = ProcessFailedEventHandler::create(Box::new(move |view, args| {
                let mut kind = COREWEBVIEW2_PROCESS_FAILED_KIND::default();
                if let Some(args) = args {
                    unsafe { args.ProcessFailedKind(&mut kind)? };
                }
                log::error!("web process failed (kind {})", kind.0);
                // The others come back by themselves, or take the whole browser
                // with them, which nothing here can load again.
                if kind != COREWEBVIEW2_PROCESS_FAILED_KIND_RENDER_PROCESS_EXITED {
                    return Ok(());
                }
                match view {
                    Some(view) if page_died(&crashes) != CrashAction::GiveUp => unsafe { view.Reload() },
                    _ => Ok(()),
                }
            }));
            let watching = unsafe {
                webview.controller().CoreWebView2().and_then(|core| core.add_ProcessFailed(&handler, &mut 0))
            };
            if let Err(e) = watching {
                log::warn!("could not watch the web process: {e}");
            }
        })
        .unwrap_or_else(|e| log::warn!("could not watch the web process: {e}"));
}

/// Auto-accept the WebView2 "Reload site?" beforeunload confirmation so it
/// never interrupts the user. This desktop app has no page-level form state
/// worth guarding; the dialog only blocks HMR reloads and extension operations.
#[cfg(all(not(feature = "cli"), windows))]
fn suppress_beforeunload_dialog<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>) {
    window
        .with_webview(|webview| {
            use webview2_com::AddScriptToExecuteOnDocumentCreatedCompletedHandler;
            use windows_core::HSTRING;
            let controller = webview.controller();
            let core = unsafe { controller.CoreWebView2().unwrap() };
            let js = String::from(
                "Object.defineProperty(window,'onbeforeunload',\
                 {get(){return null},set(){}});\
                 window.addEventListener('beforeunload',\
                 function(e){e.stopImmediatePropagation();delete e.returnValue},\
                 true);",
            );
            let _ = AddScriptToExecuteOnDocumentCreatedCompletedHandler::wait_for_async_operation(
                Box::new(move |handler| unsafe {
                    let js = HSTRING::from(js);
                    core.AddScriptToExecuteOnDocumentCreated(&js, &handler)
                        .map_err(Into::into)
                }),
                Box::new(|e, _| e),
            );
        })
        .unwrap_or_else(|e| log::warn!("could not suppress beforeunload dialog: {e}"));
}

#[cfg(not(feature = "cli"))]
fn reemit_busy_if_any<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) {
    let busy = BUSY_MODELS.lock().map(|g| g.clone()).unwrap_or_default();
    if !busy.is_empty() {
        let _ = app_handle.emit("llamacpp-busy-on-exit", &busy);
    }
}

/// Whether the exit-confirmation dialog needs a window made for it: the exit
/// is deferred for a busy model and the main window is already gone. Closing
/// the last window on Windows/Linux triggers `ExitRequested`; without a window
/// the Cancel/Force-quit dialog cannot be shown and the process (and the llama
/// worker) would linger with nothing to see.
#[cfg(not(feature = "cli"))]
fn exit_dialog_needs_window(has_main_window: bool, shutting_down: bool) -> bool {
    !has_main_window && !shutting_down
}

/// Bring the main window back so the busy-on-exit dialog is reachable. Returns
/// false when no window could be shown, in which case the caller must not keep
/// the process alive windowless.
#[cfg(not(feature = "cli"))]
fn ensure_main_window_for_exit_dialog<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>) -> bool {
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = app_handle;
        return true;
    }
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        use std::sync::atomic::Ordering;
        use tauri::Manager;
        if let Some(window) = app_handle.get_webview_window("main") {
            let _ = window.show();
            let _ = window.unminimize();
            let _ = window.set_focus();
            return true;
        }
        let Some(cfg) = app_handle
            .config()
            .app
            .windows
            .iter()
            .find(|w| w.label == "main")
            .cloned()
        else {
            return false;
        };
        let built = tauri::WebviewWindowBuilder::from_config(app_handle, &cfg)
            .and_then(|b| b.build());
        match built {
            Ok(window) => {
                log::info!("exit deferred for a busy model; main window recreated for the dialog");
                // The window may have been created hidden (Windows config).
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
                #[cfg(windows)]
                suppress_beforeunload_dialog(&window);
                // A later close must flush the webview stores again.
                CLOSE_FLUSHED.store(false, Ordering::SeqCst);
                true
            }
            Err(e) => {
                log::warn!("could not recreate the main window for the exit dialog: {e}");
                false
            }
        }
    }
}

/// Quit from the exit gate. The webview saves what it holds first (replies
/// still streaming, as interrupted; deferred stores): the close handler leaves
/// that flush to here, since it stops every streaming reply.
#[cfg(not(feature = "cli"))]
async fn quit_after_flush<R: tauri::Runtime>(app_handle: &tauri::AppHandle<R>, exit_code: i32) {
    flush_webview_before_exit(app_handle).await;
    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
    app_handle.exit(exit_code);
}

#[cfg(not(feature = "cli"))]
async fn handle_graceful_exit<R: tauri::Runtime>(
    app_handle: tauri::AppHandle<R>,
    source: &'static str,
    exit_code: i32,
) {
    use std::sync::atomic::Ordering;
    // Reap any still-running agent bash command trees before we tear down, so
    // no shell (or child it spawned) outlives the app.
    tauri_plugin_agent_tools::tools::proc::kill_all();
    let mut emitted = false;
    // Set when the window was recreated for the dialog: the fresh webview was
    // not listening for the first emit, so keep re-sending while we wait.
    let mut window_recreated = false;
    loop {
        if SHUTTING_DOWN.load(Ordering::SeqCst) {
            return;
        }
        if take_exit_cancelled() {
            log::info!("{}: exit cancelled by the user", source);
            if let Ok(mut g) = BUSY_MODELS.lock() {
                g.clear();
            }
            return;
        }
        match tauri_plugin_llamacpp::try_graceful_stop_engine(app_handle.clone(), 1).await {
            Ok(None) => {
                if let Ok(mut g) = BUSY_MODELS.lock() {
                    g.clear();
                }
                // The user may have cancelled while the stop was in flight;
                // honor that instead of quitting anyway.
                if take_exit_cancelled() {
                    log::info!("{}: exit cancelled by the user", source);
                    return;
                }
                quit_after_flush(&app_handle, exit_code).await;
                return;
            }
            Ok(Some(busy)) => {
                if let Ok(mut g) = BUSY_MODELS.lock() {
                    *g = busy.clone();
                }
                if !emitted {
                    log::warn!("{}: {} model(s) busy: {:?}", source, busy.len(), busy);
                    use tauri::Manager;
                    if exit_dialog_needs_window(
                        app_handle.get_webview_window("main").is_some(),
                        SHUTTING_DOWN.load(Ordering::SeqCst),
                    ) {
                        if !ensure_main_window_for_exit_dialog(&app_handle) {
                            // Never leave a windowless process running.
                            SHUTTING_DOWN.store(true, Ordering::SeqCst);
                            app_handle.exit(exit_code);
                            return;
                        }
                        window_recreated = true;
                        // Let the new webview load before the first emit.
                        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
                    }
                    if let Err(e) = app_handle.emit("llamacpp-busy-on-exit", &busy) {
                        log::warn!("emit llamacpp-busy-on-exit failed: {}", e);
                        quit_after_flush(&app_handle, exit_code).await;
                        return;
                    }
                    emitted = true;
                } else if window_recreated {
                    let _ = app_handle.emit("llamacpp-busy-on-exit", &busy);
                }
                tokio::time::sleep(std::time::Duration::from_secs(2)).await;
            }
            Err(e) => {
                log::warn!("{}: try_graceful_stop_engine failed: {}", source, e);
                quit_after_flush(&app_handle, exit_code).await;
                return;
            }
        }
    }
}

/// Construct the fully-configured Tauri application without entering the event loop.
///
/// This is the single source of builder configuration: plugins, the invoke
/// handler, managed [`AppState`], the `setup` hook and the generated context all
/// live here. Production goes through [`run`]; the `cowork-smoke` harness calls
/// this directly so it can capture the [`AppHandle`](tauri::AppHandle) before
/// handing the app to [`run_app`].
#[cfg(not(feature = "cli"))]
pub fn build_app() -> tauri::App {
    // A panic reaches the log, with where it happened, instead of a standard
    // error nobody sees.
    core::crash_trace::install_panic_hook();
    install_async_runtime();
    let builder = tauri::Builder::default();
    // Phone builds: record what the webview loads, since there is no console to read.
    #[cfg(any(target_os = "android", target_os = "ios"))]
    let builder = builder.on_page_load(|_webview, payload| {
        log::info!("[page] {:?} {}", payload.event(), payload.url());
    });
    // A page whose process died is loaded again; the other desktops see to that
    // window by window (`reload_on_web_process_crash`).
    #[cfg(target_os = "macos")]
    let builder = builder.on_web_content_process_terminate(|webview| {
        static CRASHES: std::sync::Mutex<Vec<std::time::Instant>> = std::sync::Mutex::new(Vec::new());
        log::error!("web process of \"{}\" terminated", webview.label());
        if page_died(&CRASHES) != CrashAction::GiveUp {
            if let Err(e) = webview.reload() {
                log::warn!("could not load the page again: {e}");
            }
        }
    });
    // Shadowed rather than mutated: under `cowork-smoke`/`e2e` the plugin below
    // is the only thing that touches `builder`, and a `mut` binding would then
    // be unused -- which CI's `clippy -D warnings` treats as an error.
    //
    // Not under `cowork-smoke`. The plugin's namespace is the bundle
    // identifier, so a harness build joined the same one as the user's own Flint:
    // starting the harness while Flint was running made the harness the *second*
    // instance, and it exited immediately, forwarding its argv to Flint. The
    // harness then reported success having run no scenarios at all, because its
    // driver thread never got an app to drive. A test driver has no business
    // claiming the application's single-instance identity.
    // Also disabled under `e2e`: single-instance keys off a per-user socket
    // (a TMPDIR socket on macOS, a D-Bus name on Linux, a named mutex on
    // Windows) that the harness's HOME override does not isolate, so a running
    // Flint would make the test binary the second instance and it would forward
    // its argv and exit before the embedded WebDriver server ever bound.
    #[cfg(all(desktop, not(feature = "cowork-smoke"), not(feature = "e2e")))]
    // Debug builds only: `FLINT_ALLOW_MULTI_INSTANCE` lets a QA build run beside the
    // user's own Flint (and beside other QA builds) instead of forwarding its argv.
    let builder = if cfg!(debug_assertions) && std::env::var_os("FLINT_ALLOW_MULTI_INSTANCE").is_some() {
        builder
    } else {
        // Flint keeps Jan's bundle identifier (`jan.ai.app`, so data paths carry
        // over), and the plugin keys its lock off that identifier: a named mutex
        // on Windows, a /tmp socket on macOS, a D-Bus name on Linux. With Jan
        // running, Flint found Jan's lock, forwarded its argv to Jan and exited
        // -- it "starts launching, then shuts down". The `semver` feature adds
        // the major version (`_1_x_x`) to the key on every platform, which Jan
        // (0.x, no semver suffix) never matches; Linux also gets its own D-Bus name.
        builder.plugin(tauri_plugin_single_instance::Builder::new().dbus_id("app.flint.desktop").callback(|app, _argv, _cwd| {
            // argv can carry deep-link URLs with tokens, so it is not logged.
            log::info!("a second instance was launched; focusing the main window");
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            // when defining deep link schemes at runtime, you must also check `argv` here
        }).build())
    };

    // #135: HTML previews are served from their own scheme so they carry
    // their own CSP instead of inheriting the app's through `about:srcdoc`.
    let builder = builder.register_uri_scheme_protocol(
        core::preview::PREVIEW_SCHEME,
        |_ctx, request| core::preview::handle(request.uri().path()),
    );

    // The Settings HTTPS proxy reaches the web search providers' API clients.
    tauri_plugin_websearch::provider::set_proxy_hook(Box::new(|url| {
        core::net::proxy::configured().and_then(|p| p.proxy_for(url))
    }));

    let mut app_builder = builder
        .plugin(tauri_plugin_os::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_llamacpp::init())
        .plugin(tauri_plugin_vector_db::init())
        .plugin(tauri_plugin_rag::init())
        .plugin(tauri_plugin_websearch::init())
        .plugin(tauri_plugin_agent_tools::init());

    #[cfg(feature = "deep-link")]
    {
        app_builder = app_builder.plugin(tauri_plugin_deep_link::init());
    }

    // e2e builds only: the embedded WebDriver server @wdio/tauri-service drives.
    // Gated behind the `e2e` feature so no release binary exposes it.
    #[cfg(feature = "e2e")]
    {
        app_builder = app_builder.plugin(tauri_plugin_wdio_webdriver::init());
    }

    #[cfg(target_os = "macos")]
    {
        app_builder = app_builder.plugin(tauri_plugin_mlx::init());
    }

    #[cfg(all(feature = "hardware", not(any(target_os = "android", target_os = "ios"))))]
    {
        app_builder = app_builder.plugin(tauri_plugin_hardware::init());
    }

    // Desktop registers the shared command list plus remote access.
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    let app_builder = app_builder.invoke_handler(core::crash_trace::traced(invoke_commands_with_extras![
        // Remote access (phone pairing and the window bridge); desktop-only.
        core::remote::commands::remote_get_status,
        core::remote::commands::remote_set_config,
        core::remote::commands::remote_start_pairing,
        core::remote::commands::remote_cancel_pairing,
        core::remote::commands::remote_confirm_pairing,
        core::remote::commands::remote_list_devices,
        core::remote::commands::remote_revoke_device,
        core::remote::commands::remote_rpc_respond,
        core::remote::commands::remote_emit_event,
        core::remote::commands::remote_upload_take,
        core::remote::commands::remote_set_preview,
        // Agent browser tools (drive the built-in browser pane); desktop-only.
        core::browser_agent::pane::browser_agent_call,
        core::browser_agent::pane::browser_agent_status,
        core::browser_agent::pane::browser_agent_tabs,
        core::browser_agent::pane::browser_agent_wait,
        core::browser_agent::pane::browser_agent_grant,
        core::browser_agent::pane::browser_agent_block,
        core::browser_agent::pane::browser_agent_rules,
        core::browser_agent::pane::browser_agent_rule_set,
        core::browser_agent::pane::browser_agent_rule_remove,
        core::browser_agent::pane::browser_agent_rules_damage,
        core::browser_agent::pane::browser_agent_rules_acknowledge_damage,
        core::browser_agent::pane::browser_agent_clear_grants,
        core::browser_agent::pane::browser_agent_grants,
        core::browser_agent::pane::browser_agent_stop,
        core::browser_agent::pane::browser_agent_resume,
        // External agents (ACP) in place of a model; desktop-only.
        core::acp_client::commands::acp_prompt,
        core::acp_client::commands::acp_cancel,
        core::acp_client::commands::acp_permission_reply,
        core::acp_client::commands::acp_host_tool_reply,
        core::acp_client::commands::acp_close,
        core::acp_client::commands::acp_probe,
    ]));

    #[cfg(any(target_os = "android", target_os = "ios"))]
    let app_builder = app_builder.invoke_handler(invoke_commands_with_extras![
        // The phone app reaches a desktop through a pinned-TLS loopback proxy.
        core::thin_client::thin_client_connect,
        core::thin_client::thin_client_forget,
        core::thin_client::thin_client_log,
        core::thin_client::thin_client_default,
    ]);

    app_builder
        .manage(AppState {
            app_token: Some(generate_app_token()),
            mcp_servers: Arc::new(Mutex::new(HashMap::new())),
            mcp_active_servers: Arc::new(Mutex::new(HashMap::new())),
            server_handle: Arc::new(Mutex::new(None)),
            tool_call_cancellations: Arc::new(Mutex::new(HashMap::new())),
            mcp_settings: Arc::new(Mutex::new(McpSettings::default())),
            mcp_shutdown_in_progress: Arc::new(Mutex::new(false)),
            mcp_monitoring_tasks: Arc::new(Mutex::new(HashMap::new())),
            mcp_starting: Arc::new(Mutex::new(HashSet::new())),
            background_cleanup_handle: Arc::new(Mutex::new(None)),
            mcp_server_pids: Arc::new(Mutex::new(HashMap::new())),
            provider_configs: Arc::new(Mutex::new(HashMap::new())),
            model_param_defaults: Arc::new(Mutex::new(HashMap::new())),
            mcp_reconnect_notify: Arc::new(tokio::sync::Notify::new()),
            mcp_last_known_tools: Arc::new(Mutex::new(HashMap::new())),
            mcp_last_known_instructions: Default::default(),
            mcp_generation: Arc::new(Mutex::new(HashMap::new())),
            mcp_lazy: Default::default(),
        })
        .manage(core::filesystem::grants::ReadGrants::with_home(
            dirs::home_dir(),
        ))
        .setup(|app| {
            // A marker left by the previous run means it did not shut down
            // cleanly; say so in the log, once, so a crash report has a lead.
            let data_folder = get_jan_data_folder_path(app.handle().clone());
            // Claude, ChatGPT and Gemini subscription providers are served by a
            // loopback bridge to the vendor CLIs; token-gated, so starting it
            // always costs nothing until a provider uses it.
            tauri::async_runtime::spawn(async {
                if let Err(error) = core::cli_bridge::ensure_started().await {
                    log::warn!("subscription bridge did not start: {error}");
                }
            });
            // Engine add-ons (the CUDA pack) live in the data folder, so a test
            // instance with its own folder never touches the user's.
            if let Some(llama) = app.try_state::<std::sync::Arc<tauri_plugin_llamacpp::LlamacppState>>() {
                let _ = llama.addon_root.set(data_folder.join("engine-addons"));
                // A custom llama-server path named by the webview runs only
                // after the user confirms it here, natively.
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                llama.custom_exe.set_confirm(std::sync::Arc::new(|exe: std::path::PathBuf| {
                    Box::pin(async move {
                        rfd::AsyncMessageDialog::new()
                            .set_level(rfd::MessageLevel::Warning)
                            .set_title("Run a custom llama-server?")
                            .set_description(format!(
                                "Flint was asked to start this program as its model server:\n\n{}\n\nOnly allow this if you chose this file yourself in Settings.",
                                tauri_plugin_llamacpp::engine::custom_exe::display_path(&exe)
                            ))
                            .set_buttons(rfd::MessageButtons::YesNo)
                            .show()
                            .await
                            == rfd::MessageDialogResult::Yes
                    })
                }));
            }
            // The RAG/memory databases live in the data folder, before any
            // frontend command can reach them.
            tauri_plugin_vector_db::manage_state(app.handle(), data_folder.join("vectordb"));
            // The Hugging Face endpoint chosen in Settings, before any search
            // or download can run.
            core::hf_endpoint::load_setting(&data_folder);
            tauri_plugin_agent_tools::tools::computer::set_active_exclusions(
                tauri_plugin_agent_tools::tools::computer::load_exclusions(&data_folder),
            );
            let earlier_run = core::crash_trace::mark_started(&data_folder);
            core::migration::legacy_guard::stamp_boot(&data_folder);
            // What a fatal exception wrote last time, if one did: read before
            // this run's handler starts a new file.
            let earlier_report = core::crash_trace::take_crash_report(&data_folder);
            let stack_note = core::crash_trace::install_crash_handler(&data_folder);
            tauri_plugin_agent_tools::breadcrumb::set_sink(core::crash_trace::breadcrumb);
            // The logger is attached further down, so what to say about the
            // earlier run and the stack is kept and logged once it is.
            core::crash_trace::set_previous_run_notice(earlier_run.is_some(), earlier_report.is_some());
            let mut crash_notes: Vec<(log::Level, String)> = Vec::new();
            match (earlier_run, earlier_report) {
                (Some(run), report) => crash_notes.push((
                    log::Level::Error,
                    core::crash_trace::unclean_message(&run, report.as_deref()),
                )),
                (None, Some(report)) => crash_notes.push((
                    log::Level::Error,
                    format!("a crash report from an earlier run was found:\n{report}"),
                )),
                (None, None) => {}
            }
            crash_notes.extend(stack_note);
            // Load the webview read grants before any IPC is served, so a path
            // the user picked in an earlier session stays readable.
            core::filesystem::grants::init(app.handle());
            core::diffusion::register(app.handle());
            core::browser_verify::commands::install_activity_mirror(app.handle());
            // Project folders the user trusted to run their own hooks and
            // subagents are recorded beside the app's settings, and stay
            // trusted.
            tauri_plugin_agent_tools::folder_trust::set_store(
                get_jan_data_folder_path(app.handle().clone()).join("trusted-folders.json"),
            );
            // A fresh install has nothing from before trust existed: close the
            // one-time migration now so no folder attached later is grandfathered.
            tauri_plugin_agent_tools::folder_trust::close_migration_if_fresh(&data_folder);
            // Toolchain folders the user let the Windows sandbox use are
            // recorded beside the app's settings.
            tauri_plugin_agent_tools::tools::toolchain_grants::set_store(
                tauri_plugin_agent_tools::tools::toolchain_grants::store_path(
                    &get_jan_data_folder_path(app.handle().clone()),
                ),
            );
            // Anything a killed run left mid-flight is settled, off the setup
            // thread: it parses every session's event log, which must not hold
            // the window back. Calls first requested after boot belong to a
            // live run and are left alone.
            {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                let boot_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                let _ = std::thread::Builder::new()
                    .name("settle-unfinished-activity".into())
                    .spawn(move || {
                        tauri_plugin_agent_tools::activity::settle_unfinished_before(
                            &data_folder,
                            boot_ms,
                        );
                    });
            }
            // AH-101/AH-102: and what became of the background jobs the last
            // process left. A job whose process is gone is interrupted, never
            // "still running"; one whose pid now belongs to something else is
            // orphaned and is not touched. Nothing is adopted on a pid alone.
            // AH-101: a job whose supervisor is still running is left alone --
            // that is the point of the supervisor. Everything else is settled.
            // Off the setup thread: it reads every owner's job records and
            // probes each live pid, none of which first paint needs.
            {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                let _ = std::thread::Builder::new()
                    .name("reconcile-background-jobs".into())
                    .spawn(move || {
                        let settled =
                            tauri_plugin_agent_tools::worker::reconcile_all(&data_folder);
                        if !settled.is_empty() {
                            log::info!(
                                "background jobs: {} left by an earlier process were settled",
                                settled.len()
                            );
                        }
                    });
            }
            // Archive: idle threads move first, before the window lists
            // threads (off by default, so this normally reads nothing); items
            // past their retention are deleted off the main thread.
            {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                let moved = core::archive::auto_archive_idle_threads(
                    &data_folder,
                    core::archive::store::now_ms(),
                );
                if moved > 0 {
                    log::info!("archive: {moved} idle thread(s) moved to the archive");
                }
                std::thread::spawn(move || {
                    // Not at launch: startup already loads the window, thread
                    // list and engine, and a slow disk pinned at 100% then.
                    std::thread::sleep(STARTUP_SWEEP_DELAY);
                    let report = core::archive::sweep_expired(
                        &data_folder,
                        core::archive::store::now_ms(),
                    );
                    if report.purged > 0 {
                        log::info!("archive: {} expired item(s) deleted", report.purged);
                    }
                });
            }
            // Request snapshots and usage counts are bounded rather than kept
            // forever. Off the main thread: a large log is a rewrite, and the
            // window should not wait for it.
            {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                std::thread::spawn(move || {
                    std::thread::sleep(STARTUP_SWEEP_DELAY);
                    if let Err(e) =
                        tauri_plugin_agent_tools::retention::compact_default(&data_folder)
                    {
                        log::warn!("request log compaction failed: {e}");
                    }
                });
            }
            // Failed or cancelled team children whose worktree holds no work
            // are removed once their grace period is over; anything with work
            // in it is kept.
            core::agent::child_reaper::reap_in_background(
                get_jan_data_folder_path(app.handle().clone()),
                STARTUP_SWEEP_DELAY,
            );
            // A log folder that cannot be written must not stop the app from
            // starting; it just runs without a log file.
            if let Err(e) = app.handle().plugin(
                tauri_plugin_log::Builder::default()
                    // Debug in dev builds only: in release every Debug line
                    // also went to the file and the webview, a constant
                    // stream of small writes on a slow disk.
                    .level(if cfg!(debug_assertions) {
                        log::LevelFilter::Debug
                    } else {
                        log::LevelFilter::Info
                    })
                    // keyring logs three Debug lines per credential lookup
                    // (~490 lines, 78 KB on one startup), all also emitted to
                    // the webview.
                    .level_for("keyring", log::LevelFilter::Info)
                    // The plugin defaults to a 40 KB cap and KeepOne, which
                    // deletes the previous app.log on each rotation. At Debug
                    // level startup alone crosses 40 KB in ~30s, so a model
                    // load that logs after startup writes its flint-llama-worker
                    // / llama.cpp diagnostics into a segment the next rotation
                    // removes -- exactly the lines needed to triage local
                    // inference. Raise the cap and archive to dated files so
                    // worker and engine logs survive. janhq/jan log fix.
                    .max_file_size(10_000_000)
                    .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepSome(5))
                    // The plugin's own layout, with values the user marked
                    // secret (a custom provider header, janhq/jan#8208)
                    // replaced before any target -- file, stdout, webview --
                    // sees the line.
                    .format(|out, message, record| {
                        let now = tauri_plugin_log::TimezoneStrategy::UseUtc.get_now();
                        let message = message.to_string();
                        out.finish(format_args!(
                            "[{:04}-{:02}-{:02}][{:02}:{:02}:{:02}][{}][{}] {}",
                            now.year(),
                            u8::from(now.month()),
                            now.day(),
                            now.hour(),
                            now.minute(),
                            now.second(),
                            record.target(),
                            record.level(),
                            crate::core::secret_values::scrub(&message)
                        ))
                    })
                    .targets([
                        tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stdout),
                        // Only the local API server's lines go to the webview:
                        // the server-logs page is the one listener, and every
                        // other line (tens a second while a model loads) was an
                        // IPC event nobody read.
                        tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Webview)
                            .filter(|meta| meta.target() == "app_lib::core::server::proxy"),
                        tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Folder {
                            path: get_jan_data_folder_path(app.handle().clone()).join("logs"),
                            file_name: Some("app".to_string()),
                        }),
                    ])
                    .build(),
            ) {
                eprintln!("could not start logging: {e}");
            }
            for (level, text) in crash_notes {
                log::log!(level, "{text}");
            }
            // The Windows window is created hidden and shown here, at the place
            // it was last left, so it never paints at the default spot and then
            // jumps. See core::window_state.
            // Started by the OS startup entry with `--minimized`: the window
            // stays hidden and the tray icon is the way back in.
            let start_minimized =
                core::autostart::launched_minimized(std::env::args());
            #[cfg(windows)]
            if let Some(window) = app.get_webview_window("main") {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                // Hide only when a tray icon exists to bring the window back;
                // without one (creation failed, or a non-desktop build) the
                // window would be unreachable, so show it normally.
                #[cfg(feature = "desktop")]
                let hide_to_tray = start_minimized && setup::ensure_tray_now(app.handle());
                #[cfg(not(feature = "desktop"))]
                let hide_to_tray = { let _ = start_minimized; false };
                if hide_to_tray {
                    let _ = window.hide();
                } else {
                    core::window_state::restore_and_show(&window, &data_folder);
                }
                core::window_state::install(&window, data_folder);
                core::webview_paint::install_repaint_nudge(&window);
                suppress_beforeunload_dialog(&window);
                reload_on_web_process_crash(&window);
            }
            #[cfg(all(
                not(windows),
                not(any(target_os = "android", target_os = "ios"))
            ))]
            if let Some(window) = app.get_webview_window("main") {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                // Hide only when a tray icon exists to bring the window back;
                // without one (creation failed, or a non-desktop build) the
                // window would be unreachable, so show it normally.
                #[cfg(feature = "desktop")]
                let hide_to_tray = start_minimized && setup::ensure_tray_now(app.handle());
                #[cfg(not(feature = "desktop"))]
                let hide_to_tray = { let _ = start_minimized; false };
                if hide_to_tray {
                    let _ = window.hide();
                } else {
                    core::window_state::restore_and_show(&window, &data_folder);
                }
                core::window_state::install(&window, data_folder);
                #[cfg(target_os = "linux")]
                reload_on_web_process_crash(&window);
            }
            // Remote access: off unless the user turned it on; if so the
            // listener starts now, with the settings they left.
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            core::remote::commands::init(app.handle());
            // A Jan up to 0.8.4 leaves its llama-server router running across an
            // in-app update; that version cannot be fixed, so reap it here.
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            {
                let data_folder = get_jan_data_folder_path(app.handle().clone());
                tauri::async_runtime::spawn_blocking(move || {
                    std::thread::sleep(STARTUP_SWEEP_DELAY);
                    let killed = core::system::orphans::sweep_orphaned_engines(&data_folder);
                    if killed > 0 {
                        log::warn!("Reaped {killed} engine process(es) left by a previous Flint");
                    }
                });
            }

            // A SIGTERM ends the process without RunEvent::Exit, so the exit
            // cleanup never ran and mlx-server, which does not watch its
            // parent, was left running. Turn the signal into a normal exit.
            #[cfg(target_os = "macos")]
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    use tokio::signal::unix::{signal, SignalKind};
                    let Ok(mut term) = signal(SignalKind::terminate()) else {
                        log::warn!("Could not listen for SIGTERM");
                        return;
                    };
                    term.recv().await;
                    log::info!("Received SIGTERM; shutting down");
                    SHUTTING_DOWN.store(true, std::sync::atomic::Ordering::SeqCst);
                    handle.exit(0);
                });
            }

            // Start migration
            let mut store_path = get_jan_data_folder_path(app.handle().clone());
            store_path.push("store.json");
            // A store that cannot be opened or saved (a read-only or full data
            // folder, a file locked by antivirus, a corrupt store.json) is
            // logged and the app starts without the migration, like every
            // other failure in this block -- not a panic before any window
            // exists (Jozkah/jan#233).
            let app_version = app.config().version.clone().unwrap_or_default();
            let stored_version = match app.handle().store(store_path.clone()) {
                Ok(store) => {
                    let stored_version = store
                        .get("version")
                        .and_then(|v| v.as_str().map(String::from))
                        .unwrap_or_default();
                    // Migrate MCP servers
                    if let Err(e) = setup::migrate_mcp_servers(app.handle().clone(), store.clone()) {
                        log::error!("Failed to migrate MCP servers: {e}");
                    }
                    // Store the new app version
                    store.set("version", serde_json::json!(app_version));
                    if let Err(e) = store.save() {
                        log::error!("Could not save {}: {e}", store_path.display());
                    }
                    stored_version
                }
                Err(e) => {
                    log::error!(
                        "Could not open {}: {e}; starting without the store migration",
                        store_path.display()
                    );
                    // Unknown: treat as unchanged, so nothing reinstalls on a guess.
                    app_version.clone()
                }
            };
            // Migration completed

            #[cfg(feature = "desktop")]
            if setup::tray_always_visible() {
                log::info!("Enabling system tray icon");
                let _ = setup::setup_tray(app.handle());
            }

            #[cfg(all(feature = "deep-link", any(windows, target_os = "linux")))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                if let Err(e) = app.deep_link().register_all() {
                    log::warn!("could not register the deep link scheme: {e}");
                }
            }

            // Initialize SQLite database for mobile platforms
            #[cfg(any(target_os = "android", target_os = "ios"))]
            {
                let app_handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = crate::core::threads::db::init_database(&app_handle).await {
                        log::error!("Failed to initialize mobile database: {}", e);
                    }
                });
            }

            setup_mcp(app);
            #[cfg(desktop)]
            setup::setup_jan_cli(app.handle().clone(), stored_version != app_version);
            if let Err(e) = setup::setup_theme_listener(app) {
                log::warn!("could not watch the system theme: {e}");
            }
            // Scheduled tasks: catch-up pass now, then a tick every 30s.
            #[cfg(desktop)]
            core::schedule::driver::start(app.handle().clone());
            #[cfg(desktop)]
            core::schedule::commands::heal_os_entry(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|e| fatal_startup(&e.to_string()))
}

/// What the user is told when the app cannot even be built. A plugin that
/// cannot resolve a per-user folder reports `unknown path`, which is what an
/// empty or missing profile directory (a scripted launch with `USERPROFILE` or
/// `HOME` pointed nowhere) looks like.
#[cfg(not(feature = "cli"))]
fn startup_failure_message(error: &str) -> String {
    let mut message = format!("Flint could not start: {error}");
    if error.contains("unknown path") {
        message.push_str(concat!(
            "\n\nA per-user folder could not be resolved. Check that the user profile ",
            "(USERPROFILE on Windows, HOME elsewhere) points at a real folder, or set ",
            "JAN_DATA_FOLDER / APPDATA / LOCALAPPDATA for an isolated run.",
        ));
    }
    message
}

/// Report a startup failure on stderr and, where there is a screen, in a
/// dialog, then exit nonzero. Replaces a bare panic nobody can read.
#[cfg(not(feature = "cli"))]
fn fatal_startup(error: &str) -> ! {
    let message = startup_failure_message(error);
    eprintln!("{message}");
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        let _ = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Error)
            .set_title("Flint could not start")
            .set_description(message.as_str())
            .set_buttons(rfd::MessageButtons::Ok)
            .show();
    }
    std::process::exit(1)
}

#[cfg(all(test, not(feature = "cli")))]
mod startup_failure_tests {
    use super::startup_failure_message;

    #[test]
    fn an_unresolvable_folder_names_the_profile_variables() {
        let m = startup_failure_message("error while initializing plugin `http`: unknown path");
        assert!(m.starts_with("Flint could not start:"), "{m}");
        assert!(m.contains("USERPROFILE"), "{m}");
        assert!(!m.contains("  "), "no runs of spaces: {m:?}");
    }

    #[test]
    fn any_other_failure_is_passed_through_plainly() {
        let m = startup_failure_message("webview missing");
        assert_eq!(m, "Flint could not start: webview missing");
    }
}
#[cfg(not(feature = "cli"))]
#[cfg_attr(
    all(mobile, any(target_os = "android", target_os = "ios")),
    tauri::mobile_entry_point
)]
pub fn run() {
    run_app(build_app());
}

/// Stack for every async-runtime worker and blocking thread.
///
/// Tokio's default is 2 MiB. Unoptimised (debug) builds keep large futures on
/// the stack, and the first git tool call of a cowork run overflowed a worker
/// there (RQA-012). Release builds use far less, so 8 MiB is a safe margin for
/// both; the CLI already runs on a 32 MiB thread for the same reason.
#[cfg(not(feature = "cli"))]
pub const ASYNC_WORKER_STACK_BYTES: usize = 8 * 1024 * 1024;

/// Hand Tauri a Tokio runtime with [`ASYNC_WORKER_STACK_BYTES`] stacks. Must
/// run before anything touches `tauri::async_runtime`. If the runtime cannot
/// be built, Tauri's default runtime is used as before.
#[cfg(not(feature = "cli"))]
fn install_async_runtime() {
    match build_async_runtime() {
        Ok(runtime) => {
            // Lives for the whole process, like Tauri's own default runtime.
            let runtime: &'static tokio::runtime::Runtime = Box::leak(Box::new(runtime));
            tauri::async_runtime::set(runtime.handle().clone());
        }
        Err(e) => log::warn!("async runtime with larger stacks unavailable: {e}"),
    }
}

#[cfg(not(feature = "cli"))]
fn build_async_runtime() -> std::io::Result<tokio::runtime::Runtime> {
    tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .thread_stack_size(ASYNC_WORKER_STACK_BYTES)
        .build()
}

#[cfg(all(test, not(feature = "cli")))]
mod async_runtime_stack_tests {
    use super::*;

    /// Puts 3 MiB on the stack in one frame: more than Tokio's 2 MiB default,
    /// well under ASYNC_WORKER_STACK_BYTES.
    #[inline(never)]
    fn three_mib_frame() -> u8 {
        let mut buf = [1u8; 3 * 1024 * 1024];
        std::hint::black_box(&mut buf);
        buf[12_345]
    }

    #[test]
    fn workers_and_blocking_threads_have_more_than_the_2_mib_default() -> std::io::Result<()> {
        let rt = build_async_runtime()?;
        // 3 MiB would overflow Tokio's default 2 MiB worker stack.
        let on_worker = rt.block_on(async { tokio::spawn(async { three_mib_frame() }).await });
        assert!(on_worker.is_ok());
        let on_blocking = rt.block_on(async { tokio::task::spawn_blocking(three_mib_frame).await });
        assert!(on_blocking.is_ok());
        Ok(())
    }
}

/// Ask the main webview to write its deferred stores, and wait for it to say
/// so. A webview that is gone or stuck costs at most `FLUSH_BEFORE_EXIT_WAIT`.
#[cfg(not(feature = "cli"))]
async fn flush_webview_before_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Listener;
    const FLUSH_BEFORE_EXIT_WAIT: std::time::Duration = std::time::Duration::from_millis(2500);
    if app.get_webview_window("main").is_none() {
        return;
    }
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let tx = std::sync::Mutex::new(Some(tx));
    let id = app.listen("flush-before-exit-done", move |_| {
        if let Some(tx) = tx.lock().ok().and_then(|mut t| t.take()) {
            let _ = tx.send(());
        }
    });
    if app.emit("flush-before-exit", ()).is_ok() {
        let _ = tokio::time::timeout(FLUSH_BEFORE_EXIT_WAIT, rx).await;
    }
    app.unlisten(id);
}

/// Attach the lifecycle-event handler and enter the platform event loop.
///
/// Consumes the [`App`](tauri::App) produced by [`build_app`] and blocks until the
/// process exits, so the smoke harness and production share one event loop.
#[cfg(not(feature = "cli"))]
pub fn run_app(app: tauri::App) {
    app.run(|app, event| {
        use std::sync::atomic::Ordering;
        // A hidden spare "Open in new window" webview must not outlive the
        // main window and keep the process running with nothing to see.
        if let RunEvent::WindowEvent {
            event: tauri::WindowEvent::Destroyed,
            label,
            ..
        } = &event
        {
            if label == "main" {
                core::solo_window::close_idle_spares(app);
            }
        }
        if let RunEvent::WindowEvent {
            event: tauri::WindowEvent::CloseRequested { api, .. },
            label,
            ..
        } = &event
        {
            if label == "main" && !SHUTTING_DOWN.load(Ordering::SeqCst) {
                // macOS: closing the window hides it; the app (and background
                // services) keep running. Quit happens via Cmd+Q / dock / tray,
                // which routes through RunEvent::ExitRequested.
                #[cfg(target_os = "macos")]
                {
                    api.prevent_close();
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                    return;
                }
                // Windows/Linux: hide to tray when the user turned on Close to
                // tray, or while the Local API Server is running and they opted
                // into keeping it alive in the background; otherwise fall
                // through to the normal quit-on-close.
                // The llamacpp engine is not a reason to keep the app resident
                // (normal chat usage keeps it alive), so it gets torn down via
                // the ExitRequested path on quit.
                #[cfg(not(target_os = "macos"))]
                if core::server::commands::CLOSE_TO_TRAY.load(Ordering::SeqCst)
                    || (is_proxy_server_running(app)
                        && core::server::commands::SERVER_RUN_IN_BACKGROUND.load(Ordering::SeqCst))
                {
                    api.prevent_close();
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                    return;
                }
                // The window is really closing. The webview defers some writes
                // (the Cowork sessions store, 1.5 s), and its pagehide flush
                // may not finish before the process ends, so ask it to flush
                // and wait (briefly) for the answer before closing for real.
                if !CLOSE_FLUSHED.swap(true, Ordering::SeqCst) {
                    api.prevent_close();
                    let app_handle = app.clone();
                    tauri::async_runtime::spawn(async move {
                        // Ask about a busy model first, while the window is
                        // still open. The flush stops every streaming reply
                        // (it saves them as interrupted), and closing the
                        // window drops the stream too: either way the engine
                        // cancels the reply, and the exit check then finds it
                        // idle and quits. The flush runs only once the app
                        // really quits (handle_graceful_exit does it).
                        if is_llamacpp_engine_running(&app_handle)
                            && !GRACEFUL_IN_PROGRESS.swap(true, Ordering::SeqCst)
                        {
                            EXIT_CANCELLED.store(false, Ordering::SeqCst);
                            let _ = app_handle.emit("llamacpp-close-attempt", ());
                            handle_graceful_exit(app_handle.clone(), "CloseRequested", 0).await;
                            GRACEFUL_IN_PROGRESS.store(false, Ordering::SeqCst);
                            // Still running means the user cancelled: the next
                            // close must flush and ask again.
                            CLOSE_FLUSHED.store(false, Ordering::SeqCst);
                            return;
                        }
                        flush_webview_before_exit(&app_handle).await;
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.close();
                        }
                    });
                    return;
                }
            }
        }
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { .. } = &event {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        if let RunEvent::ExitRequested { api, code, .. } = &event {
            if SHUTTING_DOWN.load(Ordering::SeqCst) || !is_llamacpp_engine_running(app) {
                return;
            }
            api.prevent_exit();
            let _ = app.emit("llamacpp-close-attempt", ());
            if GRACEFUL_IN_PROGRESS.swap(true, Ordering::SeqCst) {
                reemit_busy_if_any(app);
                return;
            }
            let app_handle = app.clone();
            let exit_code = code.unwrap_or(0);
            // A Cancel from an earlier attempt must not cancel this one.
            EXIT_CANCELLED.store(false, Ordering::SeqCst);
            tauri::async_runtime::spawn(async move {
                handle_graceful_exit(app_handle, "ExitRequested", exit_code).await;
                GRACEFUL_IN_PROGRESS.store(false, Ordering::SeqCst);
            });
            return;
        }
        if let RunEvent::Exit = event {
            let app_handle = app.clone();

            // Drain any debounced settings writes before the process dies so
            // jan CLI never reads a stale settings.json.
            core::app::settings_store::flush_settings();

            // A profile reused by the migration stays locked for the session;
            // unlock it so the next launch is not refused by our dead pid.
            core::migration::lock::release_session_locks();

            // External ACP agents started for conversations.
            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            tauri::async_runtime::block_on(async {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    core::acp_client::session::close_all(),
                )
                .await;
            });

            #[cfg(not(any(target_os = "ios", target_os = "android")))]
            {
                if let Some(window) = app_handle.get_webview_window("main") {
                    let _ = window.emit("app-shutting-down", ());
                    let _ = window.hide();
                }
            }

            let state = app_handle.state::<AppState>();

            // Check if cleanup already ran
            let cleanup_already_running = tokio::task::block_in_place(|| {
                tauri::async_runtime::block_on(async {
                    let handle = state.background_cleanup_handle.lock().await;
                    handle.is_some()
                })
            });

            if cleanup_already_running {
                // The cleanup (a shutdown for an update, or a force quit) ran
                // earlier; this is still the end of a clean run.
                core::crash_trace::mark_clean_exit(&get_jan_data_folder_path(app_handle.clone()));
                return;
            }

            // Run cleanup synchronously and WAIT for it to complete
            tokio::task::block_in_place(|| {
                tauri::async_runtime::block_on(core::system::shutdown::shutdown_cleanup(
                    &app_handle,
                ));
                core::crash_trace::mark_clean_exit(&get_jan_data_folder_path(app_handle.clone()));
            });
        }
    });
}

/// The setup block is easy to lose in a merge with the upstream app, and losing
/// it fails silently: a Windows window that is created hidden and never shown,
/// remote access that never starts, a previous crash that is never logged.
#[cfg(test)]
mod startup_guard_tests {
    const SOURCE: &str = include_str!("lib.rs");

    #[test]
    fn setup_shows_the_window_and_starts_the_services_it_always_did() {
        for call in [
            "core::window_state::restore_and_show(",
            "core::window_state::install(",
            "suppress_beforeunload_dialog(&window);",
            "reload_on_web_process_crash(&window);",
            "core::remote::commands::init(app.handle());",
            "for (level, text) in crash_notes {",
        ] {
            // The test's own list contains each string once; the setup block
            // must supply a second occurrence.
            assert!(
                SOURCE.matches(call).count() >= 2,
                "startup no longer runs `{call}`"
            );
        }
    }

    #[test]
    fn optional_setup_steps_cannot_abort_startup_and_every_exit_marks_clean() {
        // The needles are built from pieces so this test does not match itself.
        for needle in [
            ["register_all()", "?;"].concat(),
            ["setup_theme_listener(app)", "?;"].concat(),
        ] {
            assert_eq!(SOURCE.matches(needle.as_str()).count(), 0, "`{needle}` aborts startup");
        }
        let mark = ["mark_clean", "_exit(&get_jan"].concat();
        assert!(
            SOURCE.matches(mark.as_str()).count() >= 3,
            "confirm_exit and both exit paths must mark a clean exit"
        );
    }

    // The dialog, and so the function, is not part of the CLI build.
    #[cfg(not(feature = "cli"))]
    #[test]
    fn busy_exit_recreates_a_missing_main_window_only() {
        assert!(super::exit_dialog_needs_window(false, false));
        assert!(!super::exit_dialog_needs_window(true, false));
        assert!(!super::exit_dialog_needs_window(false, true));
    }

    #[test]
    fn graceful_exit_never_leaves_a_windowless_process() {
        // The busy branch must recreate the window or exit; losing that call
        // reintroduces the invisible Flint + worker after closing mid-generation.
        assert!(
            SOURCE.matches("ensure_main_window_for_exit_dialog(&app_handle)").count() >= 2,
            "handle_graceful_exit no longer restores the window for the busy dialog"
        );
    }

    #[test]
    fn close_asks_about_a_busy_model_before_destroying_the_window() {
        // The webview flush stops every streaming reply and destroying the main
        // window drops the stream, so the busy check has to run before both.
        let close_branch = SOURCE
            .split("WindowEvent::CloseRequested { api, .. }")
            .nth(1)
            .expect("CloseRequested handler")
            .split("RunEvent::Reopen")
            .next()
            .unwrap();
        let ask = close_branch
            .find(["handle_graceful_exit(app_handle.clone(), ", "\"CloseRequested\""].concat().as_str())
            .expect("the close handler no longer asks about a busy model");
        let flush = close_branch
            .find("flush_webview_before_exit(&app_handle)")
            .expect("the close handler flushes the webview");
        let close = close_branch.find("window.close()").expect("the close handler closes the window");
        assert!(ask < flush, "the busy check must come before the flush stops the replies");
        assert!(ask < close, "the busy check must come before the window is closed");
    }
}
