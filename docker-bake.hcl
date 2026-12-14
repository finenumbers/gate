variable "REGISTRY" {
  default = "ghcr.io"
}

variable "IMAGE_OWNER" {
  default = "finenumbers"
}

group "default" {
  targets = ["app", "poller", "migrate", "docker-agent", "awg"]
}

target "app" {
  context    = "."
  dockerfile = "Dockerfile"
  target     = "runner"
  platforms  = ["linux/amd64"]
  tags = ["${REGISTRY}/${IMAGE_OWNER}/gate:latest"]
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
  tags = ["${REGISTRY}/${IMAGE_OWNER}/gate-poller:latest"]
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
  tags = ["${REGISTRY}/${IMAGE_OWNER}/gate-docker-agent:latest"]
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
  tags = ["${REGISTRY}/${IMAGE_OWNER}/gate-awg:latest"]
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
  tags = ["${REGISTRY}/${IMAGE_OWNER}/gate-migrate:latest"]
  labels = {
    "org.opencontainers.image.source" = "https://github.com/finenumbers/gate"
    "org.opencontainers.image.title"  = "gate-migrate"
  }
}
