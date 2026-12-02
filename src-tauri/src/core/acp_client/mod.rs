//! ACP client: Flint drives an external agent (Claude Code, OpenCode, any
//! program that speaks the Agent Client Protocol over stdio) in place of a
//! model. See `protocol` for the message mapping, `connection` for the
//! JSON-RPC plumbing and `session` for the per-conversation processes.

pub mod commands;
pub mod connection;
pub mod flint_tools;
pub mod host_tools;
pub mod mcp_servers;
pub mod protocol;
pub mod session;
