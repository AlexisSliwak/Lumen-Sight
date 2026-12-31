import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {packageRoot} from './runtime.js';
import {channelName, exportPreferences, importPreferences} from '../shared/preferences.js';
import {feedbackUrl, releasesUrl} from '../shared/releases.js';
import type {Action, Input, Page} from './desktop-workspace.js';
import {openBrowser} from './services/processes.js';
import type {DesktopPreferences} from './services/preferences.js';

const toggle = (key: string, label: string, enabled: boolean): Input =>
  ({key, label, kind: 'toggle', initial: enabled ? 'Yes' : 'No'});

export function settingsPage(settings: DesktopPreferences, version: string,
  save: (contents: string) => Promise<string>, browse: (url: string) => void = openBrowser) {
  return async (key: string, target: string, fields: Readonly<Record<string, string>>): Promise<Page> => {
    let message = '';
    switch (key) {
      case 'settings': break;
      case 'preferences': {
        if (fields.channel !== 'Stable' && fields.channel !== 'Nightly') throw new Error('Choose Stable or Nightly.');
        const saved = await settings.save({
          ...settings.value,
          channel: fields.channel === 'Stable' ? 'stable' : 'nightly',
          automaticChecks: fields.checks === 'Yes', updateNotifications: fields.updates === 'Yes',
          connectionNotifications: fields.connection === 'Yes', automationNotifications: fields.automation === 'Yes',
        }, fields.downloads === 'Yes', target);
        if (!saved) message = 'Preferences changed in another window. Review the current choices and try again.';
        else if (fields.downloads === 'Yes' && fields.checks !== 'Yes') {
          message = 'Preferences saved. Background downloads are off because they require automatic checks.';
        } else message = 'Preferences saved.';
        break;
      }
      case 'reset':
        await settings.reset();
        message = 'Default preferences restored. Your account, pairings and layouts are unchanged.';
        break;
      case 'exportPreferences':
        message = 'Saved to ' + await save(exportPreferences(settings.value));
        break;
      case 'importPreferences':
        await settings.importPreferences(importPreferences(fields.archive ?? ''));
        message = 'Preferences imported. Automatic checks and background downloads kept their local settings.';
        break;
      case 'check': void settings.check(); break;
      case 'cancelUpdate': settings.cancel(); message = 'Canceled. You can check or download again.'; break;
      case 'later': await settings.dismiss(); message = 'Saved for later. Return to Updates when you’re ready.'; break;
      case 'install': case 'openInstaller': await settings.install(target, key === 'openInstaller'); break;
      case 'whatsNew': {
        const offered = settings.state;
        let changes: string | undefined;
        if (target === version) {
          const log = await readFile(join(packageRoot, 'CHANGELOG.md'), 'utf8').catch(() => '');
          changes = log.replaceAll('\r', '').split('## ' + version.split('-')[0] + '\n')[1]?.split('\n## ')[0]?.trim();
        } else if (offered?.status === 'available' && target === offered.version) {
          changes = offered.candidate.notes;
        } else throw new Error('The available release changed. Check for updates again.');
        return {title: 'What’s new in v' + target, description: changes || 'Open the release page to read these notes.',
          actions: [{key: 'settings', label: 'Back to Settings'}, {key: 'releases', label: 'Open release page', target}]};
      }
      case 'releases': {
        const offered = settings.state;
        if (target !== version && !(offered?.status === 'available' && target === offered.version)) {
          throw new Error('The release changed. Review the latest version in Settings.');
        }
        browse(releasesUrl + '/tag/v' + target);
        break;
      }
      case 'bug': case 'idea': {
        const url = feedbackUrl(key, version, process.platform);
        browse(url);
        return {title: key === 'bug' ? 'Report a bug' : 'Suggest an improvement',
          description: 'Review the draft in your browser before posting. Never include passwords, images or pairing codes.\n\nIf the browser did not open, use ' + releasesUrl.replace('/releases', '/issues/new'),
          actions: [{key: 'settings', label: 'Back to Settings'}]};
      }
      default: throw new Error('Reopen Settings to try again.');
    }
    const p = settings.value;
    const state = settings.state;
    const actions: Action[] = [];
    if (state?.status === 'available') {
      const {artifact} = state.candidate;
      const name = channelName(p.channel) + ' v' + state.version;
      const kind = artifact.kind.toUpperCase();
      if (!settings.busy) actions.push(state.downloaded
        ? {key: 'openInstaller', label: 'Update and Restart', target: state.version,
          confirm: 'Update to ' + name + ' and restart the editor? Save your work first. We’ll verify a recovery package before asking your system for permission.'}
        : {key: 'install', label: 'Download ' + kind + ' installer', target: state.version,
          confirm: 'Download and verify ' + name + ' for ' + artifact.platform + '/' + artifact.arch +
            ' (' + Math.ceil(artifact.size / 1048576) + ' MB)? You can keep editing. Nothing installs automatically.'});
      if (state.downloaded && !settings.busy) actions.push({key: 'later', label: 'Later'});
      actions.push({key: 'whatsNew', label: 'What’s new in v' + state.version, target: state.version});
    }
    actions.push(settings.busy ? {key: 'cancelUpdate', label: 'Cancel update task'} : {key: 'check', label: 'Check now'},
      {key: 'whatsNew', label: 'Current release notes', target: version});
    return {title: 'Settings', description: settings.running + (message ? '\n' + message : ''), rows: [
      {title: 'Updates · ' + settings.channel, actions, detail: settings.status + '\n' +
        (p.automaticChecks ? 'Automatic checks at launch and daily' : 'Manual checks only') + ' · ' + settings.source},
      {title: 'Preferences', detail: 'Automatic checks contact ' + settings.source +
          ' at launch and daily while open. Background downloads require automatic checks and separate permission. Only you can start installation.',
        actions: [
          {key: 'preferences', target: settings.editKey, label: 'Updates and alerts', submit: 'Save changes', fields: [
            {key: 'channel', label: 'Release channel', kind: 'choice', choices: ['Stable', 'Nightly'], initial: channelName(p.channel)},
            toggle('checks', 'Check automatically', p.automaticChecks),
            toggle('downloads', 'Download installers in the background', settings.downloads),
            toggle('updates', 'Available updates', p.updateNotifications),
            toggle('connection', 'Edge connection changes', p.connectionNotifications),
            toggle('automation', 'Automation changes', p.automationNotifications)]},
          {key: 'exportPreferences', label: 'Export'},
          {key: 'importPreferences', label: 'Import', confirm: 'Replace channel and alerts? Your local update permission stays unchanged.',
            fields: [{key: 'archive', kind: 'multiline', label: 'Paste the exported preferences JSON'}]},
          {key: 'reset', label: 'Restore defaults', confirm: 'Reset release and alert preferences? This keeps your sessions, layouts and properties.'}]},
      {title: 'Help and feedback', detail: 'For setup help, open the built-in operator guide. Use diagnostics to check the installation.',
        actions: [{key: 'guide', label: 'Operator guide'}, {key: 'guide-local', label: 'Get local link'}, {key: 'guide-stop', label: 'Stop guide'}, {key: 'doctor', label: 'Diagnostics'},
          {key: 'bug', label: 'Report a bug'}, {key: 'idea', label: 'Suggest an improvement'}]},
    ]};
  };
}
