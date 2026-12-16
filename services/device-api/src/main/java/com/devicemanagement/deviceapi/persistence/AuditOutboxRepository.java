package com.devicemanagement.deviceapi.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;

public interface AuditOutboxRepository extends JpaRepository<AuditOutboxEntity, String> {

  List<AuditOutboxEntity> findAllByOrderByOccurredAtAsc();
}
