/**
 * GitHub tools (Direct API via Octokit)
 * Will be expanded with full agentic capabilities
 */

import { Octokit } from '@octokit/rest';
import { config } from './config.js';

let octokit = null;

if (config.githubToken) {
  octokit = new Octokit({ auth: config.githubToken });
}

export function isGithubReady() {
  return !!octokit;
}

export async function listRepos() {
  if (!octokit) throw new Error('GitHub token not configured');
  const { data } = await octokit.repos.listForAuthenticatedUser({
    per_page: 30,
    sort: 'updated',
  });
  return data.map(r => ({
    name: r.name,
    full_name: r.full_name,
    private: r.private,
    url: r.html_url,
  }));
}

// More tools (readFile, writeFile, createCommit, createPR) will be added next
export async function getRepoInfo(owner, repo) {
  if (!octokit) throw new Error('GitHub token not configured');
  const { data } = await octokit.repos.get({ owner, repo });
  return data;
}
