import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const WORKSPACE_ROOT = path.join(process.cwd(), 'workspace');
const MAX_AGE_DAYS = 30; // Delete workspace files older than 30 days

function cleanupWorkspace() {
  if (!fs.existsSync(WORKSPACE_ROOT)) {
    console.log('Workspace directory does not exist — nothing to clean.');
    return { deleted: 0, freed: '0 B' };
  }

  let deletedCount = 0;
  let totalFreed = 0;

  function deleteFolderRecursive(folderPath) {
    const files = fs.readdirSync(folderPath);
    for (const file of files) {
      const currentPath = path.join(folderPath, file);
      if (fs.statSync(currentPath).isDirectory()) {
        deleteFolderRecursive(currentPath);
      } else {
        try {
          const stat = fs.statSync(currentPath);
          totalFreed += stat.size;
          fs.unlinkSync(currentPath);
          deletedCount++;
        } catch (err) {
          // File may have been removed already
        }
      }
    }
    try {
      fs.rmdirSync(folderPath);
      deletedCount++; // count the folder itself
    } catch (err) {
      // Folder may have been removed already
    }
  }

  // Walk through all subdirectories in workspace
  const entries = fs.readdirSync(WORKSPACE_ROOT, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(WORKSPACE_ROOT, entry.name);
    if (entry.isDirectory()) {
      // Check folder age
      try {
        const stat = fs.statSync(fullPath);
        const folderAgeDays = (Date.now() - stat.mtimeMs) / 1000 / 60 / 60 / 24;
        if (folderAgeDays > MAX_AGE_DAYS) {
          deleteFolderRecursive(fullPath);
        }
      } catch (err) {
        // Skip on error
      }
    }
  }

  // Also check for orphaned task/workspace folders (no corresponding job in jobs.json)
  const jobs = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data', 'jobs.json'), 'utf8'));
  const jobIds = new Set(jobs.map(j => j.id));

  function cleanupOrphanFolders(folderPath) {
    if (!fs.existsSync(folderPath)) return;
    const entries = fs.readdirSync(folderPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(folderPath, entry.name);
      if (entry.isDirectory()) {
        // If folder name doesn't match a job ID, delete it
        if (!jobIds.has(entry.name)) {
          deleteFolderRecursive(fullPath);
        } else {
          // Recurse into job folder to check for orphaned task subfolders
          cleanupOrphanFolders(fullPath);
        }
      }
    }
  }

  cleanupOrphanFolders(WORKSPACE_ROOT);

  return { deleted: deletedCount, freed: `${(totalFreed / 1024 / 1024).toFixed(2)} MB` };
}

// Run if called directly
if (require.main === module) {
  const result = cleanupWorkspace();
  console.log(`Cleaned up ${result.deleted} files/folders (freed: ${result.freed}).`);
  process.exit(0);
}

module.exports = { cleanupWorkspace };