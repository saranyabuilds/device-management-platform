package com.devicemanagement.deviceapi.pki;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.util.Optional;

/** Where the device CA's private key is kept: a file, or a Cloud KMS key. */
public interface CaKeyStore {

  /** The CA key, or empty if there is none yet. */
  Optional<CaSigningKey> load() throws IOException, GeneralSecurityException;

  /** Creates the CA key. Called only when there is no CA yet. */
  CaSigningKey create() throws IOException, GeneralSecurityException;

  /** Where the key is, for log and error messages. */
  String describe();
}
