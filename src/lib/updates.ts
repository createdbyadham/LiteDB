import { check } from '@tauri-apps/plugin-updater';
import { ask, message } from '@tauri-apps/plugin-dialog';
import { relaunch } from '@tauri-apps/plugin-process';

/**
 * Offer a newer release, if there is one, and install it on a yes.
 *
 * main.tsx starts this before the app itself loads, so a release that fails
 * while starting can still be replaced by the next one. A check inside the
 * app never ran when it failed: 2.10.0 to 2.11.1 opened blank for anyone
 * with a hosted AI provider, and none of them was offered 2.11.2.
 *
 * `quiet` keeps the launch check silent unless there is an update. The crash
 * screen's button is asked on purpose, so it says when there is none, or
 * when the check failed.
 */
export async function offerUpdate({ quiet }: { quiet: boolean }): Promise<void> {
  try {
    const update = await check();
    if (!update) {
      if (!quiet) await message('This is the latest version of LiteDB.', { title: 'No update available', kind: 'info' });
      return;
    }
    // The release notes are left out: they are the release page's markdown,
    // installer notes included, and a native dialog shows them as raw text.
    const wantsToUpdate = await ask(`LiteDB ${update.version} is ready to install.`, {
      title: 'Update available',
      kind: 'info',
      okLabel: 'Install and restart',
      cancelLabel: 'Later',
    });
    if (wantsToUpdate) {
      await update.downloadAndInstall();
      await relaunch();
    }
  } catch (error) {
    console.error('Failed to check for updates:', error);
    if (!quiet) {
      const reason = error instanceof Error ? error.message : String(error);
      await message(`Could not check for updates: ${reason}`, { title: 'Update check failed', kind: 'error' });
    }
  }
}
