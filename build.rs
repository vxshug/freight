use std::{env, path::PathBuf, process::Command};

fn main() {
    let manifest_dir =
        PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR is set by Cargo"));
    let frontend_dir = manifest_dir.join("frontend");

    // Rebuild the embedded frontend whenever its source or build configuration changes.
    for path in [
        "src",
        "public",
        "index.html",
        "package.json",
        "package-lock.json",
        "vite.config.ts",
        "tsconfig.json",
        "tsconfig.app.json",
        "tsconfig.node.json",
    ] {
        println!(
            "cargo:rerun-if-changed={}",
            frontend_dir.join(path).display()
        );
    }

    let mut command = if cfg!(windows) {
        let mut command = Command::new("cmd.exe");
        command.args(["/C", "npm", "run", "build"]);
        command
    } else {
        let mut command = Command::new("npm");
        command.args(["run", "build"]);
        command
    };
    let status = command
        .current_dir(&frontend_dir)
        .status()
        .unwrap_or_else(|error| {
            panic!(
                "failed to start `npm run build` in {}: {error}. Install Node.js and npm, then run `npm install` in frontend/",
                frontend_dir.display()
            )
        });

    if !status.success() {
        panic!("frontend build failed with status {status}");
    }
}
