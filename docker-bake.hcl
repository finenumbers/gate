variable "REGISTRY" {
  default = "ghcr.io"
}

variable "IMAGE_OWNER" {
  default = "finenumbers"
}

variable "RELEASE_TAG" {
  default = ""
}

group "default" {
  targets = ["app", "poller", "migrate", "docker-agent", "awg"]
}

target "app" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "runner"
  platforms  = ["linux/amd64"]
  tags = compact([
    "${REGISTRY}/${IMAGE_OWNER}/gate:latest",
    RELEASE_TAG != "" ? "${REGISTRY}/${IMAGE_OWNER}/gate:${RELEASE_TAG}" : "",
  ])
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate"
  }
}

target "poller" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "poller"
  platforms  = ["linux/amd64"]
  tags = compact([
    "${REGISTRY}/${IMAGE_OWNER}/gate-poller:latest",
    RELEASE_TAG != "" ? "${REGISTRY}/${IMAGE_OWNER}/gate-poller:${RELEASE_TAG}" : "",
  ])
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate-poller"
  }
}

target "docker-agent" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "docker-agent"
  platforms  = ["linux/amd64"]
  tags = compact([
    "${REGISTRY}/${IMAGE_OWNER}/gate-docker-agent:latest",
    RELEASE_TAG != "" ? "${REGISTRY}/${IMAGE_OWNER}/gate-docker-agent:${RELEASE_TAG}" : "",
  ])
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate-docker-agent"
  }
}

target "awg" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "awg"
  platforms  = ["linux/amd64"]
  tags = compact([
    "${REGISTRY}/${IMAGE_OWNER}/gate-awg:latest",
    RELEASE_TAG != "" ? "${REGISTRY}/${IMAGE_OWNER}/gate-awg:${RELEASE_TAG}" : "",
  ])
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate-awg"
  }
}

target "migrate" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "migrator"
  platforms  = ["linux/amd64"]
  tags = compact([
    "${REGISTRY}/${IMAGE_OWNER}/gate-migrate:latest",
    RELEASE_TAG != "" ? "${REGISTRY}/${IMAGE_OWNER}/gate-migrate:${RELEASE_TAG}" : "",
  ])
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate-migrate"
  }
}
