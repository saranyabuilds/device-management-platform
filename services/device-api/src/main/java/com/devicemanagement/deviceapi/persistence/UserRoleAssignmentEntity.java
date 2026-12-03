package com.devicemanagement.deviceapi.persistence;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.IdClass;
import jakarta.persistence.Table;
import java.io.Serializable;
import lombok.AllArgsConstructor;
import lombok.EqualsAndHashCode;
import lombok.Getter;
import lombok.NoArgsConstructor;

/** A role granted to a configured user through the users API. */
@Entity
@Table(name = "user_role_assignments")
@IdClass(UserRoleAssignmentEntity.Key.class)
@Getter
@NoArgsConstructor
@AllArgsConstructor
public class UserRoleAssignmentEntity {

  @Id
  @Column(name = "user_id", nullable = false, length = 100)
  private String userId;

  @Id
  @Column(name = "role_id", nullable = false, length = 100)
  private String roleId;

  @NoArgsConstructor
  @AllArgsConstructor
  @EqualsAndHashCode
  public static class Key implements Serializable {
    private String userId;
    private String roleId;
  }
}
