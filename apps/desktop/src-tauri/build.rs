fn main() {
    // A generated constants file exists only for a white-label build; the
    // upstream build has no file and falls back to the literals in `brand.rs`.
    // `rustc-check-cfg` tells the compiler the name is one this crate defines,
    // so the `cfg` below is a known condition rather than a typo it warns about.
    println!("cargo::rustc-check-cfg=cfg(strata_brand_generated)");

    // Both halves have to notice a change: Rust recompiles when the constants
    // file moves, and the shell's config is merged by Tauri from the overlay
    // beside it.
    println!("cargo:rerun-if-changed=brand.generated.rs");
    println!("cargo:rerun-if-changed=brand.overlay.json");

    if std::path::Path::new("brand.generated.rs").is_file() {
        println!("cargo:rustc-cfg=strata_brand_generated");
    }

    build_chrome_extension();

    tauri_build::build()
}

/// Build the bundled Chrome extension and write `include_bytes!` entries for
/// every file in it into OUT_DIR.
///
/// The extension is authored in TypeScript under packages/plugin-browser, so
/// cargo cannot compile it as Rust source. `bun run extension` produces dist/
/// (also the Chrome Web Store zip); this script picks its files up so the
/// shell can materialise them at runtime. Running bun from here means a plain
/// `cargo test` / `cargo build` never needs a separately remembered build step.
fn build_chrome_extension() {
    use std::path::{Path, PathBuf};
    use std::process::Command;

    let manifest_dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").expect("CARGO_MANIFEST_DIR"));
    let root = manifest_dir
        .join("..")
        .join("..")
        .join("..")
        .canonicalize()
        .unwrap_or_else(|_| manifest_dir.join("../../.."));
    let extension = root.join("packages/plugin-browser/extension");
    let dist = extension.join("dist");

    // Cargo only reruns this script when one of these moves. The directory form
    // walks the source files, so editing a page script or the manifest rebuilds.
    println!("cargo:rerun-if-changed={}", extension.join("src").display());
    for file in [
        "manifest.json",
        "popup.html",
        "offscreen.html",
        "ui.css",
        "INSTALL.txt",
        "build.ts",
        "store-key.txt",
        "icons/icon-16.png",
        "icons/icon-32.png",
        "icons/icon-48.png",
        "icons/icon-128.png",
    ] {
        println!("cargo:rerun-if-changed={}", extension.join(file).display());
    }

    let mut command = Command::new("bun");
    command.arg("run").arg(extension.join("build.ts")).current_dir(&root);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW: no console flash
    }
    match command.output() {
        Ok(output) if output.status.success() => {}
        Ok(output) => panic!(
            "could not build the Chrome extension:\n{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        ),
        Err(error) => panic!(
            "could not run bun to build the Chrome extension ({error}). \
             Install Bun or run `bun run extension` first; the shell embeds its output."
        ),
    }

    fn walk(dir: &Path, prefix: &str, out: &mut Vec<(String, PathBuf)>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir)
            .unwrap_or_else(|error| panic!("read {}: {error}", dir.display()))
            .filter_map(Result::ok)
            .collect();
        entries.sort_by_key(|entry| entry.file_name());
        for entry in entries {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() { name } else { format!("{prefix}/{name}") };
            if path.is_dir() {
                walk(&path, &relative, out);
            } else {
                out.push((relative, path));
            }
        }
    }

    let mut files = Vec::new();
    walk(&dist, "", &mut files);
    if files.is_empty() {
        panic!("the Chrome extension build produced no files under {}", dist.display());
    }
    let mut generated = String::from("pub static EXTENSION_FILES: &[(&str, &[u8])] = &[\n");
    for (relative, absolute) in files {
        generated.push_str(&format!(
            "    ({:?}, include_bytes!({:?})),\n",
            relative,
            absolute.to_string_lossy()
        ));
    }
    generated.push_str("];\n");
    let out_dir = PathBuf::from(std::env::var("OUT_DIR").expect("OUT_DIR"));
    std::fs::write(out_dir.join("extension_files.rs"), generated)
        .expect("write the generated extension file list");
}
