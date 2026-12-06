/**
 * Starter Dockerfiles with a matching .dockerignore. Written to pass the lint
 * rules in the backend linter (pinned tags, absolute WORKDIR, JSON-form
 * CMD/ENTRYPOINT, non-root USER, apt/pip hygiene, no secret-named ENV).
 */

import { t } from "../i18n/core.ts";

export interface DockerfileTemplate {
  id: string;
  label: string;
  description: string;
  dockerfile: string;
  dockerignore: string;
}

export const DOCKERFILE_TEMPLATES: readonly DockerfileTemplate[] = [
  {
    id: "node",
    label: "Node.js",
    description: "Multi-stage, npm ci for production deps, runs as the node user.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
USER node
EXPOSE 3000
CMD ["node", "server.js"]
`,
    dockerignore: `node_modules
npm-debug.log
.git
.env
dist
`,
  },
  {
    id: "python",
    label: "Python",
    description: "Slim image, pip --no-cache-dir, unprivileged user.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM python:3.12-slim
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
WORKDIR /app
RUN useradd --create-home appuser
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
USER appuser
EXPOSE 8000
CMD ["python", "-m", "app"]
`,
    dockerignore: `__pycache__/
*.pyc
.venv
.git
.env
`,
  },
  {
    id: "go",
    label: "Go",
    description: "Static binary built in a Go stage, copied into distroless nonroot.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM golang:1.23 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 go build -o /out/app .

FROM gcr.io/distroless/static:nonroot
COPY --from=build /out/app /app
USER nonroot
ENTRYPOINT ["/app"]
`,
    dockerignore: `.git
*.test
/out
.env
`,
  },
  {
    id: "rust",
    label: "Rust",
    description: "cargo release build in a Rust stage, slim Debian runtime.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM rust:1.83-slim AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/* && useradd --create-home app
COPY --from=build /src/target/release/app /usr/local/bin/app
USER app
ENTRYPOINT ["/usr/local/bin/app"]
`,
    dockerignore: `target
.git
.env
`,
  },
  {
    id: "java",
    label: "Java (Maven)",
    description: "Maven package in a JDK stage, runs the jar on a JRE image.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /src
COPY pom.xml ./
RUN mvn -q dependency:go-offline
COPY src ./src
RUN mvn -q package -DskipTests

FROM eclipse-temurin:21-jre
WORKDIR /app
RUN useradd --create-home app
COPY --from=build /src/target/*.jar /app/app.jar
USER app
ENTRYPOINT ["java", "-jar", "/app/app.jar"]
`,
    dockerignore: `target
.git
.idea
*.iml
.env
`,
  },
  {
    id: "static",
    label: "Static site (nginx)",
    description: "Serves a folder of static files with nginx.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM nginx:1.27-alpine
COPY . /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`,
    dockerignore: `.git
node_modules
*.log
.env
`,
  },
  {
    id: "dotnet",
    label: ".NET",
    description: "dotnet publish in the SDK image, ASP.NET runtime image. Rename App.dll to your assembly.",
    dockerfile: `# syntax=docker/dockerfile:1
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY *.csproj ./
RUN dotnet restore
COPY . .
RUN dotnet publish -c Release -o /out

FROM mcr.microsoft.com/dotnet/aspnet:8.0
WORKDIR /app
COPY --from=build /out .
USER app
EXPOSE 8080
ENTRYPOINT ["dotnet", "App.dll"]
`,
    dockerignore: `bin
obj
.git
.vs
**/*.user
.env
`,
  },
];

/** Returns templates with localized label and description for UI rendering. */
export function getDockerfileTemplates(): DockerfileTemplate[] {
  const keyMap: Record<string, { label: Parameters<typeof t>[0]; desc: Parameters<typeof t>[0] }> = {
    node: { label: "builder.templates.node.label", desc: "builder.templates.node.description" },
    python: { label: "builder.templates.python.label", desc: "builder.templates.python.description" },
    go: { label: "builder.templates.go.label", desc: "builder.templates.go.description" },
    rust: { label: "builder.templates.rust.label", desc: "builder.templates.rust.description" },
    java: { label: "builder.templates.java.label", desc: "builder.templates.java.description" },
    static: { label: "builder.templates.static.label", desc: "builder.templates.static.description" },
    dotnet: { label: "builder.templates.dotnet.label", desc: "builder.templates.dotnet.description" },
  };
  return DOCKERFILE_TEMPLATES.map((tpl) => {
    const keys = keyMap[tpl.id];
    if (!keys) return tpl;
    return { ...tpl, label: t(keys.label), description: t(keys.desc) };
  });
}

/** Lines of a .dockerignore that the quick-add chips offer. */
export const DOCKERIGNORE_CHIPS: readonly string[] = ["node_modules", ".git", "target", "dist", "*.log", ".env"];

/** Appends a pattern on its own line unless the file already has it. */
export function addDockerignoreLine(text: string, pattern: string): string {
  const lines = text.split("\n").map((l) => l.trim());
  if (lines.includes(pattern)) return text;
  const base = text.length === 0 || text.endsWith("\n") ? text : `${text}\n`;
  return `${base}${pattern}\n`;
}
