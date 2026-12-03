package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.LockModeType;
import java.time.LocalDateTime;
import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.JpaSpecificationExecutor;
import org.springframework.data.jpa.repository.Lock;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface DeviceRepository
    extends JpaRepository<DeviceEntity, String>, JpaSpecificationExecutor<DeviceEntity> {

  Optional<DeviceEntity> findBySerialNumber(String serialNumber);

  /** Row-locks the device so concurrent heartbeats for it are applied one at a time. */
  @Lock(LockModeType.PESSIMISTIC_WRITE)
  @Query("select d from DeviceEntity d where d.serialNumber = :serialNumber")
  Optional<DeviceEntity> findBySerialNumberForUpdate(@Param("serialNumber") String serialNumber);

  @Query(
      "select d.serialNumber from DeviceEntity d"
          + " where d.connectivityStatus = :connectedStatus and d.lastSeenAt < :cutoff")
  List<String> findSerialNumbersLastSeenBefore(
      @Param("connectedStatus") String connectedStatus, @Param("cutoff") LocalDateTime cutoff);

  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query(
      "update DeviceEntity d set d.connectivityStatus = :newStatus, d.updatedAt = :updatedAt"
          + " where d.connectivityStatus = :connectedStatus and d.lastSeenAt < :cutoff")
  int updateConnectivityForDevicesLastSeenBefore(
      @Param("connectedStatus") String connectedStatus,
      @Param("cutoff") LocalDateTime cutoff,
      @Param("newStatus") String newStatus,
      @Param("updatedAt") LocalDateTime updatedAt);
}
