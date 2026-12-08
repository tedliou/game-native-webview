// Android core of NativeWebView, built as an AAR (for Godot's Android plugin).
// Unity compiles the same Kotlin source as an .androidlib, see tools/sync.mjs.
// AGP 9 compiles Kotlin itself (built-in Kotlin), so no Kotlin plugin is applied.
plugins { id("com.android.library") version "9.1.1" }

android {
    namespace = "dev.vervecode.nativewebview"
    compileSdk = 36
    defaultConfig { minSdk = 24 }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies { implementation("androidx.webkit:webkit:1.18.0") }
