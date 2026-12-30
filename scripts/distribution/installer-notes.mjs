import assert from 'node:assert/strict';

// Both languages describe the same manifest entry. The adapter count is a
// catalog count, not a claim that individual ZIPs ship inside the installer.
export function installerInstructions(entries) {
  const copies = entries.map(instructions);
  const section = (lang, title, end) => [
    title, ...copies.map(copy => copy[lang]), end,
  ].join('\n\n');
  return {
    en: section('en', '## English', '### Commits by category'),
    zh: section('zh', '## 简体中文', '### 提交分类统计'),
  };
}

function instructions(entry) {
  const label = entry.arch === 'amd64' ? 'x64' : 'ARM64';
  const index = entry.arch === 'amd64' ? 'index.json' : 'index-arm64.json';
  const { version, name, url, sha256, bundled_adapters: adapters } = entry;
  const repository = 'Rovewire/Rovewire';
  const releases = `https://github.com/${repository}/releases`;
  const page = `${releases}/tag/v${version}`;
  assert.equal(url, `${releases}/download/v${version}/${name}`, 'Expected the official installer URL');
  const count = Object.keys(adapters).length;
  const release = `https://github.com/Rovewire/Rovewire-Adapter/releases/tag/v${version}`;
  const checksum = 'SHA-256 `' + sha256 + '`';
  const powershell = (...lines) => ['```powershell', ...lines, '```'].join('\n');
  const checkHash = powershell(`(Get-FileHash -LiteralPath '${name}' -Algorithm SHA256).Hash -eq '${sha256}'`);
  const verify = `gh attestation verify '${name}' -R ${repository}`;
  const prepare = powershell(
    `gh attestation download '${name}' -R ${repository}`,
    'gh attestation trusted-root > trusted-root.jsonl',
  );
  // GitHub CLI for Windows separates the digest algorithm and value with a dash.
  const offline = powershell(`${verify} --bundle 'sha256-${sha256}.jsonl' --custom-trusted-root trusted-root.jsonl`);
  const cli = '[GitHub CLI](https://cli.github.com/)';
  return {
    en: [
      `### Rovewire ${version} for Windows ${label}`,
      '**Windows may show “Unknown publisher”.** This installer has no Authenticode publisher signature. Keep Windows protections enabled.',
      `Download only from the [official Rovewire GitHub Release](${page}).`,
      `[Download ${name}](${url})`,
      checksum,
      '#### Verify before installing',
      'In the installer folder, open PowerShell 7. This SHA-256 check works offline and should return `True`.',
      checkHash,
      `Use the latest ${cli} to verify the GitHub build attestation for Rovewire. When online, run the following command.`,
      powershell(verify),
      '<details>\n<summary>Verify build provenance offline</summary>',
      'Before going offline, put the installer in a new folder on a trusted Windows PC with internet access. Run these commands there in PowerShell 7 to save the attestation and fresh trusted roots.',
      prepare,
      'Transfer the installer, both `.jsonl` files and these instructions securely to a PC with GitHub CLI. In that folder, run the SHA-256 check above, then run this command offline.',
      offline,
      '</details>',
      '**Do not run the installer if either check fails or cannot be completed.**',
      '#### Install or upgrade',
      'Run the installer to choose a folder. For upgrades, keep the previous folder. If you used a ZIP, exit Rovewire from Settings and select the extracted folder containing the original Rovewire.exe.',
      `[Adapter ${version}](${release}) lists ${count} agents. To import an adapter offline, save your agent’s Windows ${label} ZIP and ` +
        '`' + index + '` from that release in the same folder. Adapter updates still require a signed index. Select the ZIP in Rovewire. Install the agent separately and sign in if required.',
    ].join('\n\n'),
    zh: [
      `### Windows ${label} 版 Rovewire ${version}`,
      '**Windows 可能显示“未知发布者”。** 此安装器未使用 Authenticode 进行发布者签名。请保持 Windows 系统保护开启。',
      `请仅从 [Rovewire 官方 GitHub 发布页](${page}) 下载安装器。`,
      `[下载安装程序 ${name}](${url})`,
      checksum,
      '#### 安装前校验',
      '在安装器所在目录打开 PowerShell 7。以下命令可离线核对 SHA-256，结果应为 `True`。',
      checkHash,
      `请用最新版 ${cli} 验证 Rovewire 的 GitHub 构建来源证明。联网时运行以下命令。`,
      powershell(verify),
      '<details>\n<summary>离线验证构建来源</summary>',
      '断网前，在可信的联网 Windows 电脑上新建目录，放入安装器。在该目录打开 PowerShell 7，运行以下命令，保存此安装器的证明包和最新信任根。',
      prepare,
      '将安装器、两个 `.jsonl` 文件和本说明安全转移到已安装 GitHub CLI 的离线电脑。在同一目录先执行上方的 SHA-256 校验，再运行以下命令。',
      offline,
      '</details>',
      '**任一项校验失败或无法完成时，请勿运行安装器。**',
      '#### 安装或升级',
      '运行安装程序并选择安装目录。升级时请沿用原目录。若原先使用 ZIP 版，请先从设置中退出 Rovewire，再选择包含原 Rovewire.exe 的解压目录。',
      `[适配器 ${version}](${release}) 的目录列出 ${count} 个智能体。手动离线接入时，请将该版本中对应的 Windows ${label} 单包和 ` +
        '`' + index + '` 放在同一目录，然后在 Rovewire 中选择该 ZIP。适配器更新仍须验证索引签名。请单独安装智能体并按需登录。',
    ].join('\n\n'),
  };
}

export function verifyInstallerNotes(entries, notes) {
  const copy = installerInstructions(entries);
  const sections = notes.replaceAll('\r\n', '\n').split(/(?=^## )/m);
  assert.ok(sections.length === 2 && sections[0].startsWith(copy.en + '\n\n') &&
    sections[1].startsWith(copy.zh + '\n\n'), 'Incomplete or mismatched bilingual release notes');
}
