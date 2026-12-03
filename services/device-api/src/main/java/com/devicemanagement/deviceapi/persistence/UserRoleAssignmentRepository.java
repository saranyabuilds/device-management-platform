package com.devicemanagement.deviceapi.persistence;

import java.util.List;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.jpa.repository.Modifying;
import org.springframework.data.jpa.repository.Query;
import org.springframework.data.repository.query.Param;

public interface UserRoleAssignmentRepository
    extends JpaRepository<UserRoleAssignmentEntity, UserRoleAssignmentEntity.Key> {

  List<UserRoleAssignmentEntity> findByUserId(String userId);

  @Modifying(flushAutomatically = true, clearAutomatically = true)
  @Query("delete from UserRoleAssignmentEntity a where a.userId = :userId")
  int deleteAllForUser(@Param("userId") String userId);
}
