//! 本机的登录凭据：`<数据目录>/cloud.json`。和 config.toml 分开放——那是用户手写的文件，程序不去重写它。
//! 机器令牌只在这一个文件里，Unix 下建成 0600。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use rust_i18n::t;
use serde::{Deserialize, Serialize};

use super::client::MachineRef;

/// 登录到了哪个服务、是谁、这台机器在那边叫什么，以及机器令牌。
/// 不实现 Debug：别让令牌跟着 `{:?}` 进日志
#[derive(Serialize, Deserialize, Clone)]
pub struct Credentials {
    pub url: String,
    pub username: String,
    pub machine: MachineRef,
    pub token: String,
}

fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("cloud.json")
}

/// 没登录（文件不存在）是 None
pub fn load(data_dir: &Path) -> Result<Option<Credentials>> {
    let p = path(data_dir);
    match fs::read(&p) {
        Ok(bytes) => {
            Ok(Some(serde_json::from_slice(&bytes).with_context(|| t!("cloud.credentials_read", path = p.display()))?))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e).with_context(|| t!("cloud.credentials_read", path = p.display())),
    }
}

/// 先写临时文件再改名；临时文件一建出来就是 0600，令牌不会有一刻是别人可读的
pub fn save(data_dir: &Path, cred: &Credentials) -> Result<()> {
    let p = path(data_dir);
    let write = || -> std::io::Result<()> {
        fs::create_dir_all(data_dir)?;
        let tmp = data_dir.join(".cloud.json.tmp");
        let _ = fs::remove_file(&tmp);
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(&serde_json::to_vec_pretty(cred)?)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, &p)
    };
    write().with_context(|| t!("cloud.credentials_write", path = p.display()))
}

/// 删掉凭据；本来就没有不算错
pub fn clear(data_dir: &Path) -> Result<()> {
    let p = path(data_dir);
    match fs::remove_file(&p) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
            Err(e).with_context(|| t!("cloud.credentials_write", path = p.display()))
        }
        _ => Ok(()),
    }
}
