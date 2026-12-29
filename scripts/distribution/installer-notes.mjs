import assert from 'node:assert/strict';

// Both languages describe the same manifest entry. The adapter count is a
// catalog count, not a claim that individual ZIPs ship inside the installer.
export function installerInstructions(entry) {
  const { version, name, url, sha256, bundled_adapters: adapters } = entry;
  const count = Object.keys(adapters).length;
  const release = `https://github.com/Rovewire/Rovewire-Adapter/releases/tag/v${version}`;
  const checksum = 'SHA-256 `' + sha256 + '`';
  return {
    en: [
      '## English',
      `### Rovewire ${version} for Windows x64`,
      `[Download ${name}](${url})`,
      checksum,
      'Compare the installer’s SHA-256 with the value above. If it differs, discard the file and download it again.',
      'Run the installer to choose a folder. For upgrades, keep the previous folder. If you used a ZIP, exit Rovewire from Settings and select the extracted folder containing the original Rovewire.exe.',
      `[Adapter ${version}](${release}) lists ${count} agents. To import an adapter offline, save your agent’s Windows x64 ZIP and ` +
        '`index.json` from that release in the same folder. Select the ZIP in Rovewire. Install the agent separately and sign in if required.',
      '### Commits by category',
    ].join('\n\n'),
    zh: [
      '## 简体中文',
      `### Windows x64 版 Rovewire ${version}`,
      `[下载安装程序 ${name}](${url})`,
      checksum,
      '请核对安装程序的 SHA-256。若与上方数值不符，请删除该文件并重新下载。',
      '运行安装程序并选择安装目录。升级时请沿用原目录。若原先使用 ZIP 版，请先从设置中退出 Rovewire，再选择包含原 Rovewire.exe 的解压目录。',
      `[适配器 ${version}](${release}) 的目录列出 ${count} 个智能体。手动离线接入时，请将该版本中对应的 Windows x64 单包和 ` +
        '`index.json` 放在同一目录，然后在 Rovewire 中选择该 ZIP。请单独安装智能体并按需登录。',
      '### 提交分类统计',
    ].join('\n\n'),
  };
}

export function verifyInstallerNotes(entry, notes) {
  const copy = installerInstructions(entry);
  const sections = notes.replaceAll('\r\n', '\n').split(/(?=^## )/m);
  assert.ok(sections.length === 2 && sections[0].startsWith(copy.en + '\n\n') &&
    sections[1].startsWith(copy.zh + '\n\n'), 'Incomplete or mismatched bilingual release notes');
}
