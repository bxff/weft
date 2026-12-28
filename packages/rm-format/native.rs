//! Standalone page codec. Keep this import-free so any JS host can load
//! it synchronously, without the revision engine or its JS bindings.
#![cfg(target_arch = "wasm32")]

#[path = "../../device/revisions/src/codec.rs"]
pub mod codec;
#[path = "../../device/revisions/src/order.rs"]
pub mod order;
