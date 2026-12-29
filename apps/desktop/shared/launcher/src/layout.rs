use crate::platform::DesktopPlatform;
use serde_json::Value;
use std::{
    env, fs,
    io::{self, Write},
    path::{Component, Path, PathBuf},
};

pub fn linux_user_data_dir(xdg: Option<&Path>, home: &Path) -> PathBuf {
    xdg.filter(|p| p.is_absolute())
        .map(Path::to_owned)
        .unwrap_or_else(|| home.join(".local/share"))
        .join("rovewire")
}

pub fn macos_user_data_dir(home: &Path) -> PathBuf {
    home.join("Library/Application Support/Rovewire")
}

#[derive(Debug)]
pub struct Layout {
    program: PathBuf,
    data: PathBuf,
}

impl Layout {
    pub fn current(platform: &impl DesktopPlatform) -> io::Result<Self> {
        Self::resolve(platform, &env::current_exe()?)
    }

    pub fn resolve(platform: &impl DesktopPlatform, executable: &Path) -> io::Result<Self> {
        let exe = executable.canonicalize()?;
        let program = exe.parent().ok_or(io::ErrorKind::InvalidInput)?.to_owned();
        let data = platform.user_data_dir()?;
        if !data.is_absolute() || data.components().any(|c| c == Component::ParentDir) {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        let layout = Self { program, data };
        layout.check_destination(platform, &layout.data)?;
        Ok(layout)
    }

    // Check the nearest existing ancestor before creating anything. Comparing
    // directory identities also covers junctions, case aliases and short names.
    fn check_destination(&self, platform: &impl DesktopPlatform, path: &Path) -> io::Result<()> {
        let root = platform.file_identity(&self.program)?;
        for ancestor in path.ancestors() {
            if ancestor.try_exists()? {
                let real = ancestor.canonicalize()?;
                for dir in real.ancestors() {
                    if platform.file_identity(dir)? == root {
                        return Err(io::ErrorKind::PermissionDenied.into());
                    }
                }
                return Ok(());
            }
        }
        Err(io::ErrorKind::NotFound.into())
    }

    pub fn program(&self) -> &Path {
        &self.program
    }
    pub fn data(&self) -> &Path {
        &self.data
    }
    pub fn node(&self) -> PathBuf {
        self.program
            .join("runtime")
            .join(format!("node{}", env::consts::EXE_SUFFIX))
    }
    pub fn gateway(&self) -> PathBuf {
        self.program
            .join("runtime")
            .join(format!("rovewire-gateway{}", env::consts::EXE_SUFFIX))
    }
    pub fn service(&self) -> PathBuf {
        self.program.join("service/main.mjs")
    }
    pub fn window(&self) -> PathBuf {
        self.program
            .join("app")
            .join(format!("RovewireWindow{}", env::consts::EXE_SUFFIX))
    }
    pub fn resources(&self) -> PathBuf {
        self.program.join("resources")
    }

    pub(crate) fn prepare(&self, platform: &impl DesktopPlatform) -> io::Result<()> {
        for file in [self.node(), self.service(), self.window()] {
            if !file.is_file() {
                return Err(io::Error::new(
                    io::ErrorKind::NotFound,
                    file.display().to_string(),
                ));
            }
        }
        if !self.resources().is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                self.resources().display().to_string(),
            ));
        }
        self.check_destination(platform, &self.data)?;
        fs::create_dir_all(&self.data)
    }

    /// Only launcher-owned state. Service settings belong to Node.
    pub fn write_config(
        &self,
        platform: &impl DesktopPlatform,
        name: &str,
        mut config: Value,
    ) -> io::Result<()> {
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(io::ErrorKind::InvalidInput.into());
        }
        config
            .as_object_mut()
            .ok_or(io::ErrorKind::InvalidInput)?
            .insert("schema_version".into(), 1.into());
        let dir = self.data.join("launcher");
        self.check_destination(platform, &dir)?;
        fs::create_dir_all(&dir)?;
        let dir = dir.canonicalize()?;
        self.check_destination(platform, &dir)?;
        let mut temp = tempfile::NamedTempFile::new_in(&dir)?;
        serde_json::to_writer(&mut temp, &config)?;
        temp.flush()?;
        temp.as_file().sync_all()?;
        temp.persist(dir.join(format!("config-{name}.json")))?;
        Ok(())
    }
}
