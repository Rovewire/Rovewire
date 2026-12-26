#Requires -Version 7.2
[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutDir)
$ErrorActionPreference = 'Stop'

# The build machine needs ISCC. Portable mode installs no shortcuts, file
# associations or uninstaller, and never changes the user's Inno Setup install.
$OutDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
if (!$IsWindows -or $OutDir -notmatch '^[A-Za-z]:\\' -or (Test-Path -LiteralPath $OutDir)) {
    throw 'Use a fresh local Windows directory for the installer compiler'
}
$download = "$OutDir.exe"
if (Test-Path -LiteralPath $download) { throw 'Compiler download path already exists' }
$uri = 'https://github.com/jrsoftware/issrc/releases/download/is-7_1_1/innosetup-7.1.1-x64.exe'
$digest = '8a5a6711c3766a6e5fb74f280ba0e3551e719ce94538d901fdbd1f8f9920b3f0'
[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($OutDir)) | Out-Null
Invoke-WebRequest -Uri $uri -OutFile $download -MaximumRetryCount 2
if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $digest) {
    throw 'Inno Setup download hash mismatch'
}
$signature = Get-AuthenticodeSignature -LiteralPath $download
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Pyrsys B\.V\.,') {
    throw 'Inno Setup publisher verification failed'
}
& $download /CURRENTUSER /PORTABLE=1 /VERYSILENT /SUPPRESSMSGBOXES /SP- /NORESTART /NOICONS "/DIR=$OutDir" | Out-Host
if ($LASTEXITCODE -or !(Test-Path -LiteralPath "$OutDir\ISCC.exe" -PathType Leaf)) {
    throw "Inno Setup portable extraction failed ($LASTEXITCODE)"
}
Remove-Item -LiteralPath $download
