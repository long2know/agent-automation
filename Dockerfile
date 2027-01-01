FROM node:24-trixie-slim AS client
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vite.config.ts ./
COPY scripts/ ./scripts/
COPY shared/ ./shared/
COPY web/ ./web/
RUN npm run build:web
RUN PLAYWRIGHT_BROWSERS_PATH=/browsers npx --no-install playwright install chromium --only-shell

FROM mcr.microsoft.com/dotnet/sdk:11.0.101-resolute@sha256:2a660309f71c98a08ed4f643fa97af262918c1ceb692121c05b08ad9b5e36e01 AS build
WORKDIR /src
ENV NUGET_PACKAGES=/packages
COPY global.json Directory.Build.props ./
COPY AgentAutomation.Service/AgentAutomation.Service.csproj AgentAutomation.Service/packages.lock.json AgentAutomation.Service/
RUN dotnet restore AgentAutomation.Service --locked-mode
COPY AgentAutomation.Service/ AgentAutomation.Service/
COPY migrations/ ./migrations/
COPY --from=client /src/dist/contracts/ ./dist/contracts/
COPY --from=client /src/dist/web/ ./dist/web/
ARG REVISION
# Keep the SDK's native runtime aliases without storing two copies of the same library.
RUN dotnet publish AgentAutomation.Service -c Release -r linux-x64 --self-contained false --no-restore \
    -o /out -p:SourceRevisionId="$REVISION" -p:UseAppHost=false -p:CreateHardLinksForPublishFilesIfPossible=true \
    && test -s /out/wwwroot/index.html && test -s /out/contracts/schemas.json \
    && test -s /out/Licenses/GitHub.Copilot.Runtime-LICENSE.md \
    && mkdir /out/Licenses/NuGet && cd /packages \
    && find . -type f \( -iname 'license*' -o -iname '*eula*' -o -iname 'notice*' -o -iname '*thirdpartynotices*' -o -name '*.nuspec' \) \
       -exec cp --parents '{}' /out/Licenses/NuGet/ \;

FROM mcr.microsoft.com/dotnet/aspnet:11.0.1-resolute@sha256:5cc5fe85eb117efd296c76547c44d24ff2aea1e90000a881f0a1c15748efda60
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
    fonts-liberation libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 \
    libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    && apt-get clean && find /var/lib/apt/lists -maxdepth 1 -type f -delete
COPY --from=client /browsers/ /browsers/
COPY --from=build /out/ ./
COPY LICENSE THIRD_PARTY_NOTICES ./
ENV ASPNETCORE_ENVIRONMENT=Production ASPNETCORE_HTTP_PORTS=3000 HOME=/tmp \
    DOTNET_EnableDiagnostics=0 COPILOT_TELEMETRY_DISABLED=true PLAYWRIGHT_BROWSERS_PATH=/browsers
RUN install -d -o 1000 -g 1000 -m 0700 /app/.copilot-runtime /data \
    && chmod 0755 /app/.playwright/node/linux-x64/node
USER 1000:1000
RUN --network=none dotnet AgentAutomation.Service.dll --copilot-runtime-probe
RUN --network=none dotnet AgentAutomation.Service.dll --strava-browser-probe
EXPOSE 3000
STOPSIGNAL SIGTERM
HEALTHCHECK --interval=10s --timeout=4s --start-period=30s CMD ["dotnet", "AgentAutomation.Service.dll", "--health-probe"]
ENTRYPOINT ["dotnet", "AgentAutomation.Service.dll"]
