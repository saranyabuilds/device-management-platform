package com.devicemanagement.deviceapi.pki;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.security.GeneralSecurityException;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.util.Optional;
import org.bouncycastle.asn1.x509.AlgorithmIdentifier;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.DefaultSignatureAlgorithmIdentifierFinder;
import org.bouncycastle.operator.RuntimeOperatorException;

/**
 * Keeps the CA key in Cloud KMS (software or HSM protection): device-api sends KMS the SHA-256
 * digest of each certificate or revocation list and gets the signature back. Nobody, including
 * device-api, can read the private key; each use is logged by Cloud Audit Logs; and access is
 * granted to the server's service account alone.
 *
 * <p>The key version must already exist (deploy/gcp/device-ca-kms.sh creates it, or imports an
 * existing CA key into it). Every signature is checked against the public key before it is used.
 */
public class CloudKmsCaKeyStore implements CaKeyStore {

  private static final AlgorithmIdentifier SHA256_WITH_ECDSA =
      new DefaultSignatureAlgorithmIdentifierFinder().find("SHA256withECDSA");

  private final CloudKmsClient client;
  private final String keyVersion;

  public CloudKmsCaKeyStore(CloudKmsClient client, String keyVersion) {
    if (!keyVersion.matches("projects/[^/]+/locations/[^/]+/keyRings/[^/]+/cryptoKeys/[^/]+/cryptoKeyVersions/\\d+")) {
      throw new IllegalArgumentException(
          "DEVICE_CA_KMS_KEY must name a key version: projects/<p>/locations/<l>/keyRings/<r>/cryptoKeys/<k>/cryptoKeyVersions/<n>");
    }
    this.client = client;
    this.keyVersion = keyVersion;
  }

  @Override
  public Optional<CaSigningKey> load() throws IOException {
    return Optional.of(new KmsKey(client.publicKey(keyVersion)));
  }

  @Override
  public CaSigningKey create() throws IOException {
    // KMS created the key (or it was imported) before device-api started; there is nothing to make.
    return new KmsKey(client.publicKey(keyVersion));
  }

  @Override
  public String describe() {
    return "Cloud KMS key " + keyVersion;
  }

  private final class KmsKey implements CaSigningKey {
    private final PublicKey publicKey;

    private KmsKey(PublicKey publicKey) {
      this.publicKey = publicKey;
    }

    @Override
    public PublicKey publicKey() {
      return publicKey;
    }

    @Override
    public ContentSigner signer() {
      ByteArrayOutputStream content = new ByteArrayOutputStream();
      return new ContentSigner() {
        @Override
        public AlgorithmIdentifier getAlgorithmIdentifier() {
          return SHA256_WITH_ECDSA;
        }

        @Override
        public OutputStream getOutputStream() {
          return content;
        }

        @Override
        public byte[] getSignature() {
          byte[] data = content.toByteArray();
          try {
            byte[] signature =
                client.signDigest(keyVersion, MessageDigest.getInstance("SHA-256").digest(data));
            Signature check = Signature.getInstance("SHA256withECDSA");
            check.initVerify(publicKey);
            check.update(data);
            if (!check.verify(signature)) {
              throw new GeneralSecurityException("signature does not match the key's public key");
            }
            return signature;
          } catch (IOException | GeneralSecurityException exception) {
            throw new RuntimeOperatorException(
                "Cloud KMS could not sign with " + keyVersion + ": " + exception.getMessage(), exception);
          }
        }
      };
    }
  }
}
