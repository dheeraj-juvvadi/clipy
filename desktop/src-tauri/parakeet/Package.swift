// swift-tools-version: 6.2
//
// ClipyParakeet: NVIDIA Parakeet TDT 0.6B on the Apple Neural Engine, through
// FluidAudio (Apache-2.0, https://github.com/FluidInference/FluidAudio),
// behind a small C surface the Mac app loads with dlopen
// (`src/parakeet_ane.rs`). Experiment, opt-in at build time with
// CLIPY_PARAKEET_ANE=1 (see `build_parakeet` in `build.rs`).
//
// Why a dynamic library and not a static one like `speech_analyzer.swift`:
// FluidAudio's own manifest requires macOS 14 and calls macOS 14 APIs without
// availability guards. Linked into the app binary (minimum macOS 12.3), those
// references would be strong and the whole app could fail to launch on macOS
// 12 and 13. As a separate library that Rust only opens on macOS 14+, an
// older Mac never loads it.
//
// Tools 6.2 because `traits: []` is what keeps FluidAudio's TTS, diarizer and
// NeMo text-normalization code out: the last one is a prebuilt Rust staticlib
// (~8 MB per slice) that FluidAudio itself says to drop when the host links
// its own Rust runtime. An older toolchain cannot read this manifest, the
// build script skips the library, and the engine simply does not appear.

import PackageDescription

let package = Package(
    name: "ClipyParakeet",
    platforms: [
        .macOS(.v14)
    ],
    products: [
        .library(name: "ClipyParakeet", type: .dynamic, targets: ["ClipyParakeet"])
    ],
    dependencies: [
        // Pinned exactly; bump deliberately after reading FluidAudio's changelog.
        .package(
            url: "https://github.com/FluidInference/FluidAudio.git",
            exact: "0.18.5",
            traits: []
        )
    ],
    targets: [
        .target(
            name: "ClipyParakeet",
            dependencies: [
                .product(name: "FluidAudio", package: "FluidAudio")
            ],
            path: "Sources/ClipyParakeet"
        )
    ],
    swiftLanguageModes: [.v5]
)
