package com.devicemanagement.deviceapi.pki;

import com.devicemanagement.deviceapi.config.DeviceRegistrationProperties;
import jakarta.annotation.PostConstruct;
import java.io.IOException;
import java.io.StringReader;
import java.io.StringWriter;
import java.io.UncheckedIOException;
import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.PosixFilePermissions;
import java.security.GeneralSecurityException;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.PublicKey;
import java.security.SecureRandom;
import java.security.cert.X509CRL;
import java.security.cert.X509Certificate;
import java.security.interfaces.ECPublicKey;
import java.security.interfaces.RSAPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Collection;
import java.util.Date;
import java.util.HashSet;
import java.util.List;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import lombok.extern.slf4j.Slf4j;
import org.bouncycastle.asn1.x500.X500Name;
import org.bouncycastle.asn1.x500.X500NameBuilder;
import org.bouncycastle.asn1.x500.style.BCStyle;
import org.bouncycastle.asn1.x509.BasicConstraints;
import org.bouncycastle.asn1.x509.CRLReason;
import org.bouncycastle.asn1.x509.ExtendedKeyUsage;
import org.bouncycastle.asn1.x509.Extension;
import org.bouncycastle.asn1.x509.GeneralName;
import org.bouncycastle.asn1.x509.GeneralNames;
import org.bouncycastle.asn1.x509.KeyPurposeId;
import org.bouncycastle.asn1.x509.KeyUsage;
import org.bouncycastle.cert.X509CertificateHolder;
import org.bouncycastle.cert.X509v2CRLBuilder;
import org.bouncycastle.cert.X509v3CertificateBuilder;
import org.bouncycastle.cert.jcajce.JcaX509CRLConverter;
import org.bouncycastle.cert.jcajce.JcaX509CertificateConverter;
import org.bouncycastle.cert.jcajce.JcaX509ExtensionUtils;
import org.bouncycastle.cert.jcajce.JcaX509v3CertificateBuilder;
import org.bouncycastle.openssl.PEMParser;
import org.bouncycastle.openssl.jcajce.JcaPEMKeyConverter;
import org.bouncycastle.openssl.jcajce.JcaPEMWriter;
import org.bouncycastle.openssl.jcajce.JcaPKCS8Generator;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.OperatorCreationException;
import org.bouncycastle.asn1.x509.SubjectPublicKeyInfo;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

/**
 * The certificate authority for devices. It signs one client certificate per device (CN = serial
 * number), which the MQTT broker checks on every connection, and publishes what the broker needs
 * into {@code publishDir}: the CA certificate, the revocation list and the broker's own TLS
 * certificate. The CA certificate is kept in {@code keyDir}; the CA key is in Cloud KMS
 * ({@link CloudKmsCaKeyStore}) or, for development, a file beside it ({@link FileCaKeyStore}).
 */
@Slf4j
@Component
public class DeviceCertificateAuthority {

  public static final String CA_CERTIFICATE_FILE = "ca.crt";
  public static final String CRL_FILE = "crl.pem";
  public static final String BROKER_CERTIFICATE_FILE = "broker.crt";
  public static final String BROKER_KEY_FILE = "broker.key";
  /** Devices whose sessions the broker should close: "{@code <epoch ms> <serial>}" per line. */
  public static final String DISCONNECT_FILE = "disconnect.txt";

  private static final Duration DISCONNECT_REQUESTS_KEPT = Duration.ofHours(1);
  private static final Duration CA_VALIDITY = Duration.ofDays(3650);
  private static final Duration BROKER_CERTIFICATE_VALIDITY = Duration.ofDays(365);
  private static final Duration RENEW_BEFORE = Duration.ofDays(30);
  private static final SecureRandom RANDOM = new SecureRandom();

  private final DeviceCaProperties properties;
  private final DeviceRegistrationProperties registrationProperties;
  private final Clock clock;
  private final CaKeyStore keyStore;

  private CaSigningKey caKey;
  private X509Certificate caCertificate;

  /** With the CA key in a file in the key folder (development and tests). */
  public DeviceCertificateAuthority(
      DeviceCaProperties properties,
      DeviceRegistrationProperties registrationProperties,
      Clock clock) {
    this(properties, registrationProperties, clock, new FileCaKeyStore(properties.keyDir()));
  }

  @Autowired
  public DeviceCertificateAuthority(
      DeviceCaProperties properties,
      DeviceRegistrationProperties registrationProperties,
      Clock clock,
      CaKeyStore keyStore) {
    this.properties = properties;
    this.registrationProperties = registrationProperties;
    this.clock = clock;
    this.keyStore = keyStore;
  }

  @PostConstruct
  void initialize() {
    try {
      Files.createDirectories(properties.keyDir());
      Files.createDirectories(properties.publishDir());
      loadOrCreateCa();
      writeAtomically(
          properties.publishDir().resolve(CA_CERTIFICATE_FILE), pem(caCertificate), false);
      ensureBrokerCertificate();
    } catch (IOException | GeneralSecurityException | OperatorCreationException exception) {
      throw new IllegalStateException("Device certificate authority could not start", exception);
    }
  }

  public X509Certificate caCertificate() {
    return caCertificate;
  }

  public String caCertificatePem() {
    return pem(caCertificate);
  }

  /** Signs a client certificate for a device. The device keeps its private key. */
  public X509Certificate issueDeviceCertificate(String serialNumber, PublicKey publicKey) {
    try {
      Instant now = clock.instant();
      X500Name subject =
          new X500NameBuilder(BCStyle.INSTANCE)
              .addRDN(BCStyle.O, "Device Management Platform")
              .addRDN(BCStyle.OU, "Devices")
              .addRDN(BCStyle.CN, serialNumber)
              .build();
      X509v3CertificateBuilder builder =
          new JcaX509v3CertificateBuilder(
              caCertificate,
              randomSerial(),
              Date.from(now.minus(Duration.ofMinutes(5))),
              Date.from(now.plus(registrationProperties.certificate().validity())),
              subject,
              publicKey);
      JcaX509ExtensionUtils extensions = new JcaX509ExtensionUtils();
      builder
          .addExtension(Extension.basicConstraints, true, new BasicConstraints(false))
          .addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.digitalSignature))
          .addExtension(
              Extension.extendedKeyUsage, false, new ExtendedKeyUsage(KeyPurposeId.id_kp_clientAuth))
          .addExtension(
              Extension.subjectKeyIdentifier, false, extensions.createSubjectKeyIdentifier(publicKey))
          .addExtension(
              Extension.authorityKeyIdentifier,
              false,
              extensions.createAuthorityKeyIdentifier(caCertificate));
      return sign(builder);
    } catch (IOException | GeneralSecurityException | OperatorCreationException exception) {
      throw new IllegalStateException("Could not issue device certificate", exception);
    }
  }

  /**
   * Publishes a revocation list naming these certificate serial numbers (hex), unless the
   * published list already names exactly these and is less than half way through its validity.
   * The broker reloads whenever the file changes, so it is rewritten only when needed, but always
   * well before it expires: an expired list makes the broker refuse every device.
   */
  public void publishRevocationList(Collection<RevokedCertificate> revoked) {
    try {
      Instant now = clock.instant();
      if (publishedListIsCurrent(revoked, now)) {
        return;
      }
      X509v2CRLBuilder builder =
          new X509v2CRLBuilder(
              new X509CertificateHolder(caCertificate.getEncoded()).getSubject(),
              Date.from(now));
      builder.setNextUpdate(Date.from(now.plus(properties.crlValidity())));
      for (RevokedCertificate entry : revoked) {
        builder.addCRLEntry(
            new BigInteger(entry.certificateId(), 16),
            Date.from(entry.revokedAt()),
            entry.superseded() ? CRLReason.superseded : CRLReason.cessationOfOperation);
      }
      builder.addExtension(
          Extension.authorityKeyIdentifier,
          false,
          new JcaX509ExtensionUtils().createAuthorityKeyIdentifier(caCertificate));
      X509CRL crl =
          new JcaX509CRLConverter().getCRL(builder.build(signer()));
      writeAtomically(properties.publishDir().resolve(CRL_FILE), pem(crl), false);
      log.info("Published device revocation list with {} entries", revoked.size());
    } catch (IOException | GeneralSecurityException | OperatorCreationException exception) {
      throw new IllegalStateException("Could not publish the revocation list", exception);
    }
  }

  /**
   * Asks the broker to close these devices' sessions once it has reloaded the next revocation
   * list (call before publishing it). The broker reads {@link #DISCONNECT_FILE} when the list
   * changes and disconnects the devices added since it last looked; requests older than an hour
   * are dropped from the file.
   */
  public synchronized void requestDisconnect(Collection<String> serialNumbers) {
    if (serialNumbers.isEmpty()) {
      return;
    }
    Path file = properties.publishDir().resolve(DISCONNECT_FILE);
    long now = clock.millis();
    long cutoff = now - DISCONNECT_REQUESTS_KEPT.toMillis();
    StringBuilder content = new StringBuilder();
    try {
      if (Files.exists(file)) {
        for (String line : Files.readAllLines(file, StandardCharsets.US_ASCII)) {
          String[] parts = line.trim().split(" ");
          if (parts.length == 2 && parts[0].matches("\\d+") && Long.parseLong(parts[0]) >= cutoff) {
            content.append(line.trim()).append('\n');
          }
        }
      }
      for (String serial : serialNumbers) {
        content.append(now).append(' ').append(serial).append('\n');
      }
      writeAtomically(file, content.toString(), false);
    } catch (IOException exception) {
      throw new UncheckedIOException("Could not ask the broker to disconnect " + serialNumbers, exception);
    }
  }

  private boolean publishedListIsCurrent(Collection<RevokedCertificate> revoked, Instant now) {
    Path file = properties.publishDir().resolve(CRL_FILE);
    if (!Files.exists(file)) {
      return false;
    }
    try (PEMParser parser = new PEMParser(new StringReader(Files.readString(file)))) {
      X509CRL current =
          new JcaX509CRLConverter().getCRL((org.bouncycastle.cert.X509CRLHolder) parser.readObject());
      current.verify(caCertificate.getPublicKey());
      Instant issued = current.getThisUpdate().toInstant();
      Instant expires = current.getNextUpdate().toInstant();
      Instant halfway = issued.plus(Duration.between(issued, expires).dividedBy(2));
      Set<BigInteger> listed = new HashSet<>();
      if (current.getRevokedCertificates() != null) {
        current.getRevokedCertificates().forEach(entry -> listed.add(entry.getSerialNumber()));
      }
      Set<BigInteger> wanted =
          revoked.stream()
              .map(entry -> new BigInteger(entry.certificateId(), 16))
              .collect(Collectors.toSet());
      return now.isBefore(halfway) && listed.equals(wanted);
    } catch (IOException | GeneralSecurityException | RuntimeException exception) {
      return false;
    }
  }

  /** Reads a PEM public key ("BEGIN PUBLIC KEY"), EC P-256/P-384 or RSA of 2048 bits or more. */
  public static PublicKey parsePublicKey(String pem) {
    if (pem == null || pem.isBlank()) {
      throw new IllegalArgumentException("publicKeyPem is required");
    }
    try (PEMParser parser = new PEMParser(new StringReader(pem))) {
      Object parsed = parser.readObject();
      if (!(parsed instanceof SubjectPublicKeyInfo info)) {
        throw new IllegalArgumentException("publicKeyPem must be a PEM public key (BEGIN PUBLIC KEY)");
      }
      PublicKey key = new JcaPEMKeyConverter().getPublicKey(info);
      if (key instanceof ECPublicKey ec && ec.getParams().getCurve().getField().getFieldSize() >= 256) {
        return key;
      }
      if (key instanceof RSAPublicKey rsa && rsa.getModulus().bitLength() >= 2048) {
        return key;
      }
      throw new IllegalArgumentException(
          "publicKeyPem must be an EC key of 256 bits or more, or an RSA key of 2048 bits or more");
    } catch (IOException exception) {
      throw new IllegalArgumentException("publicKeyPem is not a valid PEM public key");
    }
  }

  public static X509Certificate parseCertificate(String pem) {
    try (PEMParser parser = new PEMParser(new StringReader(pem))) {
      return new JcaX509CertificateConverter()
          .getCertificate((X509CertificateHolder) parser.readObject());
    } catch (IOException | GeneralSecurityException | ClassCastException exception) {
      throw new IllegalStateException("Stored certificate cannot be read", exception);
    }
  }

  /** PEM text of a certificate, revocation list, public key or private key. */
  public static String pem(Object value) {
    StringWriter out = new StringWriter();
    try (JcaPEMWriter writer = new JcaPEMWriter(out)) {
      if (value instanceof PrivateKey key) {
        // PKCS#8 ("BEGIN PRIVATE KEY") keeps the curve, which OpenSSL needs to load the key.
        writer.writeObject(new JcaPKCS8Generator(key, null));
      } else {
        writer.writeObject(value);
      }
    } catch (IOException exception) {
      throw new UncheckedIOException(exception);
    }
    return out.toString();
  }

  /** A revoked certificate, by its serial number in hex. */
  public record RevokedCertificate(String certificateId, Instant revokedAt, boolean superseded) {}

  private void loadOrCreateCa()
      throws IOException, GeneralSecurityException, OperatorCreationException {
    Path certificateFile = properties.keyDir().resolve(CA_CERTIFICATE_FILE);
    Optional<CaSigningKey> key = keyStore.load();
    if (Files.exists(certificateFile)) {
      caCertificate = parseCertificate(Files.readString(certificateFile));
      // Never replace an existing CA silently: every device certificate would stop working.
      if (key.isEmpty()) {
        throw new IllegalStateException(
            "The device CA certificate is in " + certificateFile + " but its key is missing ("
                + keyStore.describe() + "). Restore the key, or set DEVICE_CA_KMS_KEY to the KMS key"
                + " that holds it. To start a new CA instead, move ca.crt away: every device then"
                + " needs a new certificate.");
      }
      if (!sameKey(caCertificate.getPublicKey(), key.get().publicKey())) {
        throw new IllegalStateException(
            "The device CA certificate in " + certificateFile + " does not belong to "
                + keyStore.describe() + ". Import the CA's key into it (deploy/gcp/device-ca-kms.sh),"
                + " or point DEVICE_CA_KMS_KEY at the right key version.");
      }
      caKey = key.get();
      checkSigning();
      log.info(
          "Loaded device CA {} ({})", caCertificate.getSubjectX500Principal().getName(), keyStore.describe());
      return;
    }

    caKey = key.isPresent() ? key.get() : keyStore.create();
    X500Name name =
        new X500NameBuilder(BCStyle.INSTANCE)
            .addRDN(BCStyle.O, "Device Management Platform")
            .addRDN(BCStyle.CN, registrationProperties.certificate().issuerName())
            .build();
    Instant now = clock.instant();
    X509v3CertificateBuilder builder =
        new JcaX509v3CertificateBuilder(
            name,
            randomSerial(),
            Date.from(now.minus(Duration.ofMinutes(5))),
            Date.from(now.plus(CA_VALIDITY)),
            name,
            caKey.publicKey());
    JcaX509ExtensionUtils extensions = new JcaX509ExtensionUtils();
    builder
        .addExtension(Extension.basicConstraints, true, new BasicConstraints(0))
        .addExtension(
            Extension.keyUsage, true, new KeyUsage(KeyUsage.keyCertSign | KeyUsage.cRLSign))
        .addExtension(
            Extension.subjectKeyIdentifier,
            false,
            extensions.createSubjectKeyIdentifier(caKey.publicKey()));
    caCertificate = sign(builder);
    writeAtomically(certificateFile, pem(caCertificate), false);
    log.warn(
        "Created a new device CA ({}); its certificate is in {}. Devices trust only certificates it signs.",
        keyStore.describe(),
        properties.keyDir());
  }

  /** Signs a test value and checks it, so a key the service cannot use stops it at startup. */
  private void checkSigning() throws OperatorCreationException, GeneralSecurityException, IOException {
    ContentSigner signer = signer();
    byte[] probe = "device-ca-startup-check".getBytes(StandardCharsets.US_ASCII);
    signer.getOutputStream().write(probe);
    Signature verifier = Signature.getInstance("SHA256withECDSA");
    verifier.initVerify(caCertificate.getPublicKey());
    verifier.update(probe);
    if (!verifier.verify(signer.getSignature())) {
      throw new IllegalStateException("The device CA key's signatures do not verify");
    }
  }

  /** The same EC key (same point), whatever provider produced each object. */
  private static boolean sameKey(PublicKey a, PublicKey b) {
    if (a instanceof ECPublicKey ecA && b instanceof ECPublicKey ecB) {
      return ecA.getW().equals(ecB.getW());
    }
    return Arrays.equals(a.getEncoded(), b.getEncoded());
  }

  /** (Re)issues the broker's TLS certificate when missing, expiring, or for other names or CA. */
  private void ensureBrokerCertificate()
      throws IOException, GeneralSecurityException, OperatorCreationException {
    Path certificateFile = properties.publishDir().resolve(BROKER_CERTIFICATE_FILE);
    Path keyFile = properties.publishDir().resolve(BROKER_KEY_FILE);
    if (Files.exists(certificateFile) && Files.exists(keyFile)) {
      X509Certificate current = parseCertificate(Files.readString(certificateFile));
      boolean fresh = current.getNotAfter().toInstant().isAfter(clock.instant().plus(RENEW_BEFORE));
      boolean sameCa = current.getIssuerX500Principal().equals(caCertificate.getSubjectX500Principal());
      if (fresh && sameCa && verifiedByCa(current) && dnsNames(current).equals(Set.copyOf(properties.brokerHostnames()))) {
        return;
      }
    }

    KeyPair keyPair = newEcKeyPair();
    Instant now = clock.instant();
    X509v3CertificateBuilder builder =
        new JcaX509v3CertificateBuilder(
            caCertificate,
            randomSerial(),
            Date.from(now.minus(Duration.ofMinutes(5))),
            Date.from(now.plus(BROKER_CERTIFICATE_VALIDITY)),
            new X500NameBuilder(BCStyle.INSTANCE)
                .addRDN(BCStyle.O, "Device Management Platform")
                .addRDN(BCStyle.CN, properties.brokerHostnames().get(0))
                .build(),
            keyPair.getPublic());
    GeneralName[] names =
        properties.brokerHostnames().stream()
            .map(host -> new GeneralName(GeneralName.dNSName, host))
            .toArray(GeneralName[]::new);
    builder
        .addExtension(Extension.basicConstraints, true, new BasicConstraints(false))
        .addExtension(Extension.keyUsage, true, new KeyUsage(KeyUsage.digitalSignature))
        .addExtension(
            Extension.extendedKeyUsage, false, new ExtendedKeyUsage(KeyPurposeId.id_kp_serverAuth))
        .addExtension(Extension.subjectAlternativeName, false, new GeneralNames(names));
    X509Certificate certificate = sign(builder);
    // The broker runs as another user in its own container, so it must be able to read the key.
    // Only device-api and the broker mount this folder.
    writeAtomically(keyFile, pem(keyPair.getPrivate()), false);
    writeAtomically(certificateFile, pem(certificate), false);
    log.info("Issued broker TLS certificate for {}", properties.brokerHostnames());
  }

  private boolean verifiedByCa(X509Certificate certificate) {
    try {
      certificate.verify(caCertificate.getPublicKey());
      return true;
    } catch (GeneralSecurityException exception) {
      return false;
    }
  }

  private static Set<String> dnsNames(X509Certificate certificate) throws GeneralSecurityException {
    Collection<List<?>> names = certificate.getSubjectAlternativeNames();
    if (names == null) {
      return Set.of();
    }
    return names.stream()
        .filter(name -> Integer.valueOf(GeneralName.dNSName).equals(name.get(0)))
        .map(name -> String.valueOf(name.get(1)))
        .collect(Collectors.toCollection(HashSet::new));
  }

  private X509Certificate sign(X509v3CertificateBuilder builder)
      throws GeneralSecurityException, OperatorCreationException {
    return new JcaX509CertificateConverter().getCertificate(builder.build(signer()));
  }

  private ContentSigner signer() throws OperatorCreationException {
    return caKey.signer();
  }

  private static KeyPair newEcKeyPair() throws GeneralSecurityException {
    KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
    generator.initialize(new ECGenParameterSpec("secp256r1"), RANDOM);
    return generator.generateKeyPair();
  }

  /** Positive 159-bit serial numbers: unique in practice and within the 20-byte limit. */
  private static BigInteger randomSerial() {
    return new BigInteger(159, RANDOM).setBit(158);
  }

  static void writeAtomically(Path target, String content, boolean ownerOnly)
      throws IOException {
    Path temporary = Files.createTempFile(target.getParent(), "." + target.getFileName(), ".tmp");
    try {
      Files.writeString(temporary, content, StandardCharsets.US_ASCII);
      try {
        Files.setPosixFilePermissions(
            temporary, PosixFilePermissions.fromString(ownerOnly ? "rw-------" : "rw-r--r--"));
      } catch (UnsupportedOperationException ignored) {
        // Not a POSIX file system (Windows development): keep the default permissions.
      }
      try {
        Files.move(temporary, target, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
      } catch (AtomicMoveNotSupportedException exception) {
        Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING);
      }
    } finally {
      Files.deleteIfExists(temporary);
    }
  }
}
