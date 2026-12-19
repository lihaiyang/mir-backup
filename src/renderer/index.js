import BackupPanel from './components/BackupPanel.vue';
import { setPluginContext } from './api';
import './styles.css';

export function activate(ctx) {
  setPluginContext(ctx);

  ctx.panels.registerGlobal({
    id: 'mir-backup',
    label: 'Backup',
    subtitle: 'Backup',
    icon: '🗄',
    order: 47,
    component: BackupPanel
  });

  if (ctx.commands?.register) {
    ctx.commands.register({
      id: 'mir-backup:open',
      label: 'Backup: 打开备份面板',
      run: () => {
        ctx.panels.activateGlobal('mir-backup');
      }
    });
  }

  ctx.logger?.info?.('mir-backup renderer plugin activated');
}

export function deactivate() {
  setPluginContext(null);
}
