# Flutter-capable builder.
#
# The base builder-linux image carries the runner agent, git, node, railpack
# and zip — everything the pipeline runner needs — but deliberately NO Flutter
# SDK (its Dockerfile notes Flutter belongs in a specialized image). This is
# that image: base + the Flutter stable SDK with web enabled, so a Flutter
# project builds to static files (build/web) inside the pipeline instead of
# forcing the customer to pre-build.
FROM 192.168.88.171:5000/spinforge/builder-linux:20260812073806

ENV FLUTTER_HOME=/opt/flutter \
    PUB_CACHE=/opt/flutter/.pub-cache
ENV PATH="${FLUTTER_HOME}/bin:${FLUTTER_HOME}/bin/cache/dart-sdk/bin:${PATH}"

# Flutter's tools refuse to run inside a git repo they don't "own" and need a
# writable SDK/pub cache; the runner task may not be uid 0, so open perms.
RUN git config --system --add safe.directory "${FLUTTER_HOME}" \
 && git clone --depth 1 -b stable https://github.com/flutter/flutter.git "${FLUTTER_HOME}" \
 && flutter config --enable-web --no-analytics \
 && flutter precache --web \
 && flutter --version \
 && chmod -R a+rwX "${FLUTTER_HOME}"
