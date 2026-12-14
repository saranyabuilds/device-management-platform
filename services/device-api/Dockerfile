FROM maven:3.9.11-eclipse-temurin-21 AS build

WORKDIR /workspace

COPY pom.xml ./
RUN mvn -B dependency:go-offline

COPY src src
RUN mvn -B clean package

FROM eclipse-temurin:21-jre

WORKDIR /app

COPY --from=build /workspace/target/device-api-*.jar app.jar

# Device CA folders, owned by the app user so new volumes mounted here are writable.
RUN mkdir -p /var/lib/device-api/ca /var/lib/device-api/ca-public \
  && chown -R 10001:10001 /var/lib/device-api \
  && chmod 700 /var/lib/device-api/ca

EXPOSE 8080

USER 10001:10001

ENTRYPOINT ["java", "-jar", "app.jar"]
