; One stable per-user identity across releases, including a change of folder.
; Only the separately compiled test installer may redirect Windows locations.
#ifdef TestRoot
  #define Identity "Rovewire.Test." + TestId
  #define Product "Rovewire Installer Test " + TestId
  #define Programs TestRoot + "\Programs"
  #define DataDir TestRoot + "\Data\Rovewire"
  #define Maintenance TestRoot + "\Maintenance"
  #define Desktop TestRoot + "\Desktop"
  #define StartMenu TestRoot + "\Start"
#else
  #define Identity "Rovewire.Desktop"
  #define Product "Rovewire"
  #define Programs "{localappdata}\Programs"
  #define DataDir "{localappdata}\Rovewire"
  #define Maintenance "{localappdata}\Rovewire.Setup"
  #define Desktop "{userdesktop}"
  #define StartMenu "{userprograms}"
#endif
#define Running "Local\" + Identity + ".Running"

[Setup]
AppId={#Identity}
AppName=Rovewire
AppVersion={#ReleaseVersion}
AppPublisher=Rovewire
AppPublisherURL=https://github.com/Rovewire/Rovewire
AppSupportURL=https://github.com/Rovewire/Rovewire/issues
AppUpdatesURL=https://github.com/Rovewire/Rovewire/releases
VersionInfoProductName={#Product}
VersionInfoProductTextVersion={#ReleaseVersion}
VersionInfoTextVersion={#ReleaseVersion}
SetupArchitecture=x64
; Inno Setup 7 uses its x64 bootstrap on Windows 11 ARM64.
; Only the matching native application payload may be installed.
#if TargetArch == "arm64"
ArchitecturesAllowed=arm64
#else
ArchitecturesAllowed=x64os
#endif
MinVersion=10.0
PrivilegesRequired=lowest
SetupMutex=Local\{#Identity}.Setup
AppMutex={#Running}
DefaultDirName={#Programs}\Rovewire
DisableDirPage=no
AppendDefaultDirName=no
UsePreviousAppDir=yes
UsePreviousTasks=yes
AllowUNCPath=no
DirExistsWarning=no
DisableProgramGroupPage=yes
DisableWelcomePage=yes
DisableReadyPage=no
UninstallDisplayName=Rovewire
UninstallDisplayIcon={app}\Rovewire.exe
UninstallFilesDir={#Maintenance}
; Never replay delete records for a previously occupied folder after relocation.
UninstallLogMode=overwrite
CloseApplications=no
RestartApplications=no
Compression=lzma2/normal
SolidCompression=yes
ExtraDiskSpaceRequired={#PayloadBytes}
SetupIconFile=..\src\native\Rovewire.ico
WizardStyle=modern dynamic windows11
WizardImageFile={#BrandDir}\swift-white-128.png
WizardImageBackColor=$6E760F
WizardImageBackColorDynamicDark=$3B3720
WizardSmallImageFile={#BrandDir}\swift-black-48.png
WizardSmallImageFileDynamicDark={#BrandDir}\swift-white-48.png
WizardImageStretch=no
ShowLanguageDialog=no
LanguageDetectionMethod=uilanguage

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
Name: "zh"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Messages]
en.WizardSelectDir=Install Rovewire
zh.WizardSelectDir=安装 Rovewire
en.SelectDirDesc=Where would you like to install Rovewire?
zh.SelectDirDesc=选择安装位置
en.SelectDirLabel3=Choose an empty folder or the folder containing your original Rovewire.exe from the official ZIP.
zh.SelectDirLabel3=选择空文件夹，或选择旧版官方 ZIP 解压后包含 Rovewire.exe 的文件夹。
en.SelectDirBrowseLabel=Setup remembers this location for future updates. Existing settings and connections are kept.
zh.SelectDirBrowseLabel=后续升级会自动沿用此位置。你的设置和连接会保留。
en.SetupAppRunningError=%1 is running. Choose Exit Rovewire in Settings, then click OK to retry. Hiding the window in the system tray keeps Rovewire running.
zh.SetupAppRunningError=%1 正在运行。请在设置中选择“退出 Rovewire”，再点“确定”重试。收进托盘后应用仍在运行。
en.UninstallAppRunningError=Please exit %1 from Settings before uninstalling, then click OK to retry.
zh.UninstallAppRunningError=卸载前请在设置中退出 %1，再点“确定”重试。
en.ConfirmUninstall=Uninstall %1 and remove its shortcuts? You can choose whether to keep your local data in the next step.
zh.ConfirmUninstall=确定卸载 %1 并移除快捷方式吗？下一步可以选择是否保留本机数据。
en.FinishedHeadingLabel=Rovewire is installed
zh.FinishedHeadingLabel=Rovewire 已安装
en.FinishedLabel=To pin Rovewire, show the shortcut below and right-click it. Choose "Pin to taskbar" or "Pin to Start". On Windows 11, try "Show more options" or search for Rovewire in Start.
zh.FinishedLabel=需要固定图标时，勾选下方的“显示快捷方式”，再右键选择“固定到任务栏”或“固定到‘开始’屏幕”。Windows 11 可点“显示更多选项”，也可在开始菜单搜索 Rovewire。

[CustomMessages]
en.Upgrade=Upgrade Rovewire
zh.Upgrade=升级 Rovewire
en.Repair=Repair Rovewire
zh.Repair=修复 Rovewire
en.Versions=Installed %1    →    New version %2
zh.Versions=已安装 %1    →    新版本 %2
en.CurrentVersion=Installed version %1
zh.CurrentVersion=已安装版本 %1
en.UpgradeFolder=Your previous folder is selected. You can move Rovewire to a different folder during this upgrade.
zh.UpgradeFolder=已选中上次的安装目录。你也可以在升级时将 Rovewire 移到其他文件夹。
en.RepairFolder=Setup will restore program files for this version. You can also choose a different location.
zh.RepairFolder=将重新安装当前版本的程序文件。也可以选择其他安装位置。
en.KeepSettings=Your settings, connections and local data will be kept.
zh.KeepSettings=你的设置、连接和本机数据会保留。
en.UpgradeButton=&Upgrade
zh.UpgradeButton=升级(&U)
en.RepairButton=&Repair
zh.RepairButton=修复(&R)
en.NewerInstalled=Version %1 is already installed. To protect your data, use that installer or a newer one.
zh.NewerInstalled=已安装更高版本 %1。为保护数据，请使用该版本或更新的安装器。
en.Portable=Upgrade a portable installation
zh.Portable=升级已解压的 Rovewire
en.DesktopIcon=Create a desktop shortcut
zh.DesktopIcon=创建桌面快捷方式
en.Shortcuts=A shortcut in the Start menu is included.
zh.Shortcuts=已包含开始菜单快捷方式
en.Launch=Open Rovewire
zh.Launch=打开 Rovewire
en.Pin=Show shortcut to pin to taskbar or Start
zh.Pin=显示快捷方式，以便固定到任务栏或开始屏幕
en.BadFolder=Choose an empty local folder or an intact, officially released Rovewire folder. Avoid a drive root, a linked directory or a location that overlaps with app data.
zh.BadFolder=请选择本机空文件夹或完整的官方旧版目录。请避开磁盘根目录、链接目录和应用数据目录。
en.InUse=Rovewire is still running. Choose Exit Rovewire in Settings, then try again.
zh.InUse=Rovewire 仍在运行。请先在设置中选择“退出 Rovewire”，再重试。
en.LinkConflict=A different shortcut named Rovewire already exists. Rename it before installing, or turn off the desktop shortcut.
zh.LinkConflict=已存在指向其他程序的同名快捷方式。请先重命名，或取消创建桌面快捷方式。
en.Leftovers=Some files could not be safely identified or removed. Review the following folder.
zh.Leftovers=部分文件无法确认归属或未能清理，请检查以下文件夹。
en.Busy=Another installation or removal is in progress. Try again when it finishes.
zh.Busy=安装或卸载正在进行，请等待完成后重试。
en.UnverifiedSource=Setup cannot verify the previous installation. Restore its original folder or uninstall it before moving Rovewire.
zh.UnverifiedSource=无法核实上次安装的目录。请恢复原目录或先卸载，再将 Rovewire 安装到其他位置。
en.ForeignRuntime=Unrecognized files or an interrupted backup were found in the program folder. Move them to a safe location before retrying.
zh.ForeignRuntime=程序目录内有未登记的文件或上次中断留下的备份。请将这些内容移到安全位置后重试。
en.CannotReplace=Cannot safely replace all program files. Close apps using this folder and check that it is writable.
zh.CannotReplace=无法安全替换程序文件。请关闭占用此文件夹的程序，并检查写入权限。
en.StagingSpace=Free up at least %1 MiB more on the drive containing the temporary folder and run Setup again.
zh.StagingSpace=临时文件夹所在的磁盘空间不足。请再释放至少 %1 MiB 空间后重新安装。
en.DestinationSpace=Free up at least %1 MiB more on the installation drive or choose another drive and run Setup again.
zh.DestinationSpace=安装位置的磁盘空间不足。请再释放至少 %1 MiB 空间或选择其他磁盘后重新安装。
en.SpaceUnknown=Setup could not check free disk space. Check that the drive is available and try again.
zh.SpaceUnknown=无法检查磁盘剩余空间。请确认磁盘可用后重试。
en.Preparing=Preparing and checking Rovewire files…
zh.Preparing=正在准备并检查 Rovewire 的程序文件…
en.Recovery=The original files could not all be restored. The remaining backup is here
zh.Recovery=部分文件未能还原，请保留以下备份目录
en.DataQuestion=Keep your local Rovewire data?
zh.DataQuestion=要保留 Rovewire 的本机数据吗？
en.DataDetails=Settings, connections, local history, installed adapters and logs are stored here. External project folders are unaffected.
zh.DataDetails=此处保存设置、连接、本地记录、已安装的适配器和日志。外部项目文件夹不受影响。
en.Keep=Keep data (recommended)
zh.Keep=保留数据（推荐）
en.Remove=Delete local data
zh.Remove=删除本机数据
en.ConfirmPurge=Permanently delete Rovewire's local data? This cannot be undone. Choose No to keep it.
zh.ConfirmPurge=确定永久删除 Rovewire 的本机数据吗？此操作无法撤销。选择“否”将保留数据。
en.PurgeFailed=Some local data was kept because a folder was linked, inaccessible or still in use. Check the following location before deleting anything manually.
zh.PurgeFailed=部分本机数据已保留。目录可能含有链接、无法访问或仍在使用。请先检查以下位置，再决定是否手动删除。
en.UnsafeUninstall=The installation directory has been redirected. Restore the original folder before uninstalling.
zh.UnsafeUninstall=安装目录中存在重定向。请先恢复原始文件夹，再卸载。

[Tasks]
Name: "desktopicon"; Description: "{cm:DesktopIcon}"; GroupDescription: "{cm:Shortcuts}"

[Files]
; Stage the whole bundle before replacing any installed files. A partial
; copy cannot be accepted by clicking Skip in a per-file error dialog.
Source: "{#Payload}\*"; DestDir: "{tmp}\payload"; Flags: dontcopy recursesubdirs

[Icons]
; Remove a shortcut only if it still points to this installation.
Name: "{#StartMenu}\Rovewire"; Filename: "{app}\Rovewire.exe"; WorkingDir: "{app}"; Flags: uninsneveruninstall
Name: "{#Desktop}\Rovewire"; Filename: "{app}\Rovewire.exe"; WorkingDir: "{app}"; Tasks: desktopicon; Flags: uninsneveruninstall

[UninstallDelete]
Type: dirifempty; Name: "{#Maintenance}"

[Run]
#ifndef TestRoot
Filename: "{app}\Rovewire.exe"; WorkingDir: "{app}"; Description: "{cm:Launch}"; Flags: nowait postinstall skipifsilent
Filename: "{win}\explorer.exe"; Parameters: "/select,""{#StartMenu}\Rovewire.lnk"""; Description: "{cm:Pin}"; Flags: nowait postinstall skipifsilent unchecked
#endif

[Code]
#include "folders.iss"
#include "upgrade.iss"
#include "uninstall.iss"
