// Embeds the app icon and Windows version resource into CategoryHopper.exe.
// The icon is one 16/32/48/256 .ico shared with the installer and the web UI.

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    println!("cargo:rerun-if-changed=../assets/CategoryHopper.ico");
    let mut res = winres::WindowsResource::new();
    res.set_icon("../assets/CategoryHopper.ico");
    res.set("FileDescription", "CategoryHopper");
    res.set("ProductName", "CategoryHopper");
    res.set("CompanyName", "Dolac84");
    res.set("LegalCopyright", "MIT License");
    res.set("OriginalFilename", "CategoryHopper.exe");
    res.set("FileVersion", "2.4.0.0");
    res.set("ProductVersion", "2.4.0");
    res.set_version_info(winres::VersionInfo::FILEVERSION, 0x0002_0004_0000_0000);
    res.set_version_info(winres::VersionInfo::PRODUCTVERSION, 0x0002_0004_0000_0000);
    res.compile().expect("embed Windows icon and version resource");
}
