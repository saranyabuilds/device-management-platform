package com.devicemanagement.deviceapi.pki;

import java.io.IOException;
import java.io.StringReader;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.interfaces.ECPrivateKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.util.Optional;
import org.bouncycastle.asn1.pkcs.PrivateKeyInfo;
import org.bouncycastle.jcajce.provider.asymmetric.util.EC5Util;
import org.bouncycastle.openssl.PEMParser;
import org.bouncycastle.openssl.jcajce.JcaPEMKeyConverter;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.OperatorCreationException;
import org.bouncycastle.operator.jcajce.JcaContentSignerBuilder;

/**
 * Keeps the CA key in {@code ca.key} (PKCS#8, mode 0600) in the key folder. For development and
 * tests; deployments should use {@link CloudKmsCaKeyStore}, so the key is never a file.
 */
public class FileCaKeyStore implements CaKeyStore {

  static final String CA_KEY_FILE = "ca.key";

  private final Path keyFile;

  public FileCaKeyStore(Path keyDir) {
    this.keyFile = keyDir.resolve(CA_KEY_FILE);
  }

  @Override
  public Optional<CaSigningKey> load() throws IOException, GeneralSecurityException {
    if (!Files.exists(keyFile)) {
      return Optional.empty();
    }
    try (PEMParser parser = new PEMParser(new StringReader(Files.readString(keyFile)))) {
      PrivateKey privateKey =
          new JcaPEMKeyConverter().getPrivateKey((PrivateKeyInfo) parser.readObject());
      return Optional.of(new FileKey(privateKey, publicKeyOf(privateKey)));
    }
  }

  @Override
  public CaSigningKey create() throws IOException, GeneralSecurityException {
    KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
    generator.initialize(new ECGenParameterSpec("secp256r1"), new SecureRandom());
    KeyPair keyPair = generator.generateKeyPair();
    DeviceCertificateAuthority.writeAtomically(
        keyFile, DeviceCertificateAuthority.pem(keyPair.getPrivate()), true);
    return new FileKey(keyPair.getPrivate(), keyPair.getPublic());
  }

  @Override
  public String describe() {
    return "key file " + keyFile;
  }

  /** Derives the EC public key (Q = d·G) from the private key. */
  private static PublicKey publicKeyOf(PrivateKey privateKey) throws GeneralSecurityException {
    if (!(privateKey instanceof ECPrivateKey ec)) {
      throw new GeneralSecurityException("The device CA key must be an EC key");
    }
    var curve = EC5Util.convertSpec(ec.getParams());
    var q = curve.getG().multiply(ec.getS()).normalize();
    var w = new ECPoint(q.getAffineXCoord().toBigInteger(), q.getAffineYCoord().toBigInteger());
    return KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(w, ec.getParams()));
  }

  private record FileKey(PrivateKey privateKey, PublicKey publicKey) implements CaSigningKey {
    @Override
    public ContentSigner signer() throws OperatorCreationException {
      return new JcaContentSignerBuilder("SHA256withECDSA").build(privateKey);
    }
  }
}
