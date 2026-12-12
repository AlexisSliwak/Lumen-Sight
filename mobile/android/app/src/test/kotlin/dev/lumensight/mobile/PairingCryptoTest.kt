package dev.lumensight.mobile

import org.bouncycastle.crypto.params.Ed25519PublicKeyParameters
import org.bouncycastle.crypto.signers.Ed25519Signer
import org.junit.Assert.*
import org.junit.Test

class PairingCryptoTest {
    private fun hex(value: String): ByteArray = value.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    @Test fun matchesRfc8032RawSeedSignature() {
        val seed = hex("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60")
        val signature = PairingCrypto.sign(seed, byteArrayOf())
        assertArrayEquals(hex("e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"), signature)
    }
    @Test fun generatedIdentitySignsAndRejectsTamperedPayload() {
        val keys = PairingCrypto.generate()
        val privateKey = requireNotNull(keys["private_key"])
        val publicKey = requireNotNull(keys["public_key"])
        assertEquals(32, privateKey.size)
        assertEquals(32, publicKey.size)
        val payload = "home-bound pairing challenge".toByteArray()
        val signature = PairingCrypto.sign(privateKey, payload)
        val verifier = Ed25519Signer().apply { init(false, Ed25519PublicKeyParameters(publicKey, 0)) }
        verifier.update(payload, 0, payload.size)
        assertTrue(verifier.verifySignature(signature))
        verifier.update(byteArrayOf(1), 0, 1)
        assertFalse(verifier.verifySignature(signature))
        assertThrows(IllegalArgumentException::class.java) { PairingCrypto.sign(byteArrayOf(1), payload) }
    }
}
