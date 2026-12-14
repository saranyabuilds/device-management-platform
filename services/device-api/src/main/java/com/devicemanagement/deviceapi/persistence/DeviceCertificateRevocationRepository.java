package com.devicemanagement.deviceapi.persistence;

import org.springframework.data.jpa.repository.JpaRepository;

public interface DeviceCertificateRevocationRepository
    extends JpaRepository<DeviceCertificateRevocationEntity, String> {}
