//! Headless HTTP server for the production browser application.

pub mod agent;
pub mod agent_runs;
pub mod auth;
pub mod campaign_driver;
pub mod control;
pub mod coordinator;
pub mod data;
pub mod engine;
pub mod events;
pub mod files;
pub mod guest_rpc;
pub mod limiter;
pub mod mcp;
pub mod provider;
pub mod rooms;
pub mod resources;
pub mod runner;
pub mod server;
pub mod session_reads;
pub mod session_worktree;
pub mod settings;
pub mod uploads;
#[path = "../remote/static_files.rs"]
pub mod static_files;
