//! harl — raw 层（行级内容寻址 + zstd pack，逐字节可逆）和 canonical 层（跨 harness 的事件流）。

pub mod churn;
pub mod composition;
pub mod event;
#[cfg(test)]
mod golden;
pub mod hash;
pub mod import;
pub mod normalize;
mod pack;
pub mod places;
pub mod programs;
pub mod resume;
pub mod stats;
pub mod store;
