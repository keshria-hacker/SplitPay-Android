plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Parallel beta installs have a distinct data directory and signing identity.
val standaloneBeta = providers.gradleProperty("standaloneBeta").orNull == "true"

android {
    namespace  = "com.splitpay.app"
    // compileSdk 37 is the max level AGP 9.4.x can compile against.
    compileSdk = 37

    defaultConfig {
        applicationId = "com.splitpay.app"
        manifestPlaceholders["appLabel"] = "@string/app_name"
        minSdk        = 24
        // FIX: was 35. Google Play has required new apps AND app updates to
        // target Android 16 (API 36) since August 31, 2026 — an app still
        // targeting 35 can no longer be submitted or updated on Play as of
        // this build. Bumped to 36; re-smoke-test predictive back and any
        // other API-36 behavior changes before shipping (see MainActivity's
        // hardware-back handling, which already uses OnBackPressedCallback
        // rather than the removed Activity.onBackPressed()/KEYCODE_BACK path).
        targetSdk     = 36
        // versionCode must strictly increase for a device to install this over
        // an already-installed build; versionName is the human-facing version
        // and must be kept in step with the two chips in index.html's About
        // screen (they are hardcoded) and with the release tag on GitHub.
        versionCode   = 7
        versionName   = "1.3.3"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

        // Pure Kotlin/Java bytecode - compatible with all device architectures (ARM, ARM64, x86, x86_64)
    }

    signingConfigs {
        getByName("debug") {
            enableV1Signing = true
            enableV2Signing = true
        }
        // ── Release signing ──────────────────────────────────────────────────
        // REQUIRED before Play Store upload. Uncomment and supply values.
        // Best practice: read credentials from environment variables — NEVER
        // commit passwords to source control.
        //
        // Build command: ./gradlew bundleRelease
        // Output: app/build/outputs/bundle/release/app-release.aab
        //
        // create("release") {
        //     storeFile    = file(System.getenv("KEYSTORE_PATH") ?: "splitpay-release.jks")
        //     storePassword = System.getenv("STORE_PASSWORD") ?: ""
        //     keyAlias      = System.getenv("KEY_ALIAS")      ?: ""
        //     keyPassword   = System.getenv("KEY_PASSWORD")   ?: ""
        // }
    }

    buildTypes {
        release {
            if (standaloneBeta) {
                applicationIdSuffix = ".beta"
                manifestPlaceholders["appLabel"] = "@string/beta_app_name"
            }
            isMinifyEnabled   = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
            // Uncomment once signingConfigs.release is configured above:
            // signingConfig = signingConfigs.getByName("release")
        }
        debug {
            applicationIdSuffix = ".debug"
            isDebuggable        = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        viewBinding = true
        buildConfig = true
    }

    // FIX: Explicit AAB split config (Play Store uses these for per-device delivery)
    bundle {
        language { enableSplit = true }
        density  { enableSplit = true }
        abi      { enableSplit = true }
    }

    // Lint — non-fatal so CI still passes; revisit MissingTranslation if you add locales
    lint {
        abortOnError       = false
        checkReleaseBuilds = true
        disable            += setOf("MissingTranslation", "ExtraTranslation")
    }

    // FIX: Exclude files that inflate the APK/AAB with no benefit
    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
            excludes += "/META-INF/NOTICE*"
            excludes += "/META-INF/LICENSE*"
            excludes += "/*.txt"
            excludes += "/*.properties"
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")

    // AndroidX Core
    implementation("androidx.core:core-ktx:1.19.0")
    implementation("androidx.appcompat:appcompat:1.8.0")

    // WebView (enhanced support across all API 24+ WebView versions)
    implementation("androidx.webkit:webkit:1.17.0")

    // Material Design
    implementation("com.google.android.material:material:1.14.0")

    // Layouts
    implementation("androidx.constraintlayout:constraintlayout:2.2.2")

    // Activity
    implementation("androidx.activity:activity-ktx:1.13.0")

    // Splash Screen API — provides proper API 31+ adaptive splash screen
    // and eliminates the cold-start white flash on older API levels.
    // FIX: was 1.0.1 (July 2022) — two stable minor versions behind. 1.2.0
    // is current stable and fixes several splash→activity theme-handoff
    // bugs that touch exactly the installSplashScreen() + edge-to-edge path
    // MainActivity.onCreate() runs on every launch.
    implementation("androidx.core:core-splashscreen:1.2.0")
}

// Bundle the same documentation that ships with the source tree.
abstract class BundleGuide : DefaultTask() {
    @get:InputFile
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val readme: RegularFileProperty
    @get:InputFiles
    @get:PathSensitive(PathSensitivity.NAME_ONLY)
    abstract val bankModules: ConfigurableFileCollection
    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun bundle() {
        bankModules.forEach { module ->
            module.copyTo(output.file("js/bank/" + module.name).get().asFile, overwrite = true)
        }
        readme.get().asFile.copyTo(output.file("README.md").get().asFile, overwrite = true)
    }
}
androidComponents.onVariants { variant ->
    val guide = tasks.register<BundleGuide>("bundle${variant.name.replaceFirstChar { it.uppercase() }}Guide") {
        bankModules.from(rootProject.file("server/src/statement-parser.js"), rootProject.file("server/src/money.js"))
        readme.set(rootProject.layout.projectDirectory.file("README.md"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(guide, BundleGuide::output)
}
