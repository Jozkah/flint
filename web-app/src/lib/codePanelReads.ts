import {
  projectListDir,
  projectReadFile,
  type ProjectFile,
  type ProjectListing,
} from '@janhq/tauri-plugin-agent-tools-api'
import { invokeCommand } from '@/lib/backend'

/** How the Code panel lists a folder and reads a file of the session's tree. */
export type CodePanelReads = {
  listDir: (dataFolder: string, folder: string, rel: string) => Promise<ProjectListing>
  readFile: (
    dataFolder: string,
    folder: string,
    rel: string,
    allowSensitive: boolean
  ) => Promise<ProjectFile>
}

/** The desktop app: the attached folder, read by the agent tools plugin. */
export const desktopReads: CodePanelReads = {
  listDir: (dataFolder, folder, rel) => projectListDir(dataFolder, folder, rel),
  readFile: (dataFolder, folder, rel, allowSensitive) =>
    projectReadFile(dataFolder, folder, rel, allowSensitive),
}

/**
 * A session `flint serve` runs: named by its id only. The server knows the
 * folder it works in (its own checkout when it has one), so no path to a
 * folder is sent, and it never opens a credentials file.
 */
export const serverReads = (id: string): CodePanelReads => ({
  listDir: (_dataFolder, _folder, rel) =>
    invokeCommand<ProjectListing>('agent_run_list_dir', { id, rel }),
  readFile: (_dataFolder, _folder, rel) =>
    invokeCommand<ProjectFile>('agent_run_read_file', { id, rel }),
})
