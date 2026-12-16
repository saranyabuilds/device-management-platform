package com.devicemanagement.deviceapi.pki;

import java.security.PublicKey;
import org.bouncycastle.operator.ContentSigner;
import org.bouncycastle.operator.OperatorCreationException;

/** The device CA's key pair: its public key, and a signer that uses the private key. */
public interface CaSigningKey {

  PublicKey publicKey();

  /** A signer for one certificate or revocation list (SHA-256 with ECDSA). */
  ContentSigner signer() throws OperatorCreationException;
}
