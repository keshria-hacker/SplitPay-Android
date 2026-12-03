package com.splitpay.app.util

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/* ═══════════════════════════════════════════════════════════════════
   SplitPay — SecretStore.kt
   Android-Keystore-backed encryption for the one persistent secret the
   app can hold: the merchant gateway API key.

   Why not SharedPreferences alone?
     `allowBackup=false` keeps the file off cloud backups, but anything
     that can read app-private storage (root, a bug in another channel)
     would read the key verbatim. The key lives in the Android Keystore
     instead: the Keystore hands out a non-exportable AES key, and only
     the ciphertext is written to SharedPreferences.

   Plaintext never touches disk. If the Keystore is unavailable (rare,
   some broken OEM builds), put() reports failure instead of silently
   falling back to writing the key in the clear.
   ═══════════════════════════════════════════════════════════════════ */

class SecretStore(context: Context, private val keyAlias: String) {

    private val prefs = context.applicationContext
        .getSharedPreferences(PREFS_FILE, Context.MODE_PRIVATE)

    /** Encrypt and persist [value]. Returns false if the Keystore refused. */
    fun put(name: String, value: String): Boolean = try {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, secretKey())
        val ciphertext = cipher.doFinal(value.toByteArray(Charsets.UTF_8))
        val packed = Base64.encodeToString(cipher.iv + ciphertext, Base64.NO_WRAP)
        prefs.edit().putString(name, packed).commit()
    } catch (_: Exception) {
        false
    }

    /** Decrypted value, or "" when absent/unreadable (e.g. key was reset). */
    fun get(name: String): String {
        return try {
            val packed = prefs.getString(name, null) ?: return ""
            val bytes = Base64.decode(packed, Base64.NO_WRAP)
            if (bytes.size <= IV_BYTES) return ""
            val iv = bytes.copyOfRange(0, IV_BYTES)
            val ciphertext = bytes.copyOfRange(IV_BYTES, bytes.size)
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(TAG_BITS, iv))
            String(cipher.doFinal(ciphertext), Charsets.UTF_8)
        } catch (_: Exception) {
            ""
        }
    }

    fun remove(name: String) {
        prefs.edit().remove(name).commit()
    }

    private fun secretKey(): SecretKey {
        val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (keyStore.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry)?.let { return it.secretKey }

        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build()
        )
        return generator.generateKey()
    }

    companion object {
        private const val PREFS_FILE = "splitpay_secrets"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val IV_BYTES = 12
        private const val TAG_BITS = 128
    }
}
