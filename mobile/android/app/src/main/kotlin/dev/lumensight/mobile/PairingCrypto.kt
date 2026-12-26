package dev.lumensight.mobile

import java.security.SecureRandom
import org.bouncycastle.crypto.params.Ed25519PrivateKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer

/** Raw 32-byte Ed25519 seed/public-key format matches existing paired phone identities. */
internal object PairingCrypto {
    fun generate(): Map<String, ByteArray> {
        val key = Ed25519PrivateKeyParameters(SecureRandom())
        return mapOf("private_key" to key.encoded, "public_key" to key.generatePublicKey().encoded)
    }
    fun sign(seed: ByteArray, input: ByteArray): ByteArray {
        require(seed.size == 32) { "An Ed25519 seed must be 32 bytes." }
        return Ed25519Signer().apply {
            init(true, Ed25519PrivateKeyParameters(seed, 0))
            update(input, 0, input.size)
        }.generateSignature()
    }
}
