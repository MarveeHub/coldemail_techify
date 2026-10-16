import { defineRailway, github, project, service } from "railway/iac";
import { currentGitHubRepository } from "./repository.ts";

export default defineRailway(() => {
  const leadSourcing = service("lead-sourcing", {
    source: github(currentGitHubRepository()),
    build: {
      builder: "DOCKERFILE",
      dockerfilePath: "Dockerfile",
    },
    deploy: {
      cronSchedule: "0 * * * *",
      numReplicas: 1,
      restartPolicyType: "NEVER",
    },
  });

  return project("TechifyAI-Cold-Email-Template", {
    resources: [leadSourcing],
  });
});
