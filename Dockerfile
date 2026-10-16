FROM node:24-bookworm-slim

# The sourcing processors are Python. Normalization, qualification, current-employment
# validation, work-email enrichment and email verification are reviewed Python contracts
# that the bounded sourcing runtime shells out to, so the same rules apply in a container
# as on a laptop. They import only the standard library, so the interpreter is the entire
# requirement and there is nothing to install on top of it.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build:pipeline

# Prove both runtimes are in the image, and that the processors the sourcing run depends on
# were actually copied in and parse under this interpreter. A missing processor should fail
# the build, not the first scheduled firing that reaches enrichment.
RUN node --version \
  && python3 --version \
  && python3 -m compileall -q \
    skills/apify-lead-sourcing/scripts \
    skills/list-optimize/scripts \
    skills/email-verification/scripts

ENV NODE_ENV=production

CMD ["npm", "run", "pipeline:scheduled"]
