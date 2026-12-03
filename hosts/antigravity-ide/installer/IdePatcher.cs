using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using System.Web.Script.Serialization;

namespace AntiTokenIdeSetup
{
    internal sealed class ContractInfo
    {
        public string Version { get; set; }
        public string MarkerIdeMainHook { get; set; }
    }

    internal sealed class IdeInspection
    {
        public string InstallDir { get; set; }
        public bool IsValid { get; set; }
        public bool IsPatched { get; set; }
        public bool HasBackup { get; set; }
        public bool IsRunning { get; set; }
        public string Error { get; set; }
    }

    internal sealed class PatchResult
    {
        public string InstallDir { get; set; }
        public bool BackupCreated { get; set; }
        public bool Restored { get; set; }
    }

    internal static class IdePatcher
    {
        private const string ResourcePrefix = "AntiTokenIdeSetup.Assets.";

        public static readonly string[] AssetNames =
        {
            "antigravity-stats-ide-bundle.js",
            "quota-service.cjs",
            "aggregate-stats.cjs",
            "injection-contract.cjs",
            "loader.cjs"
        };

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        public static ContractInfo LoadContract()
        {
            byte[] raw = ReadEmbeddedAsset("contract.json");
            var dict = Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(raw));
            string version = GetString(dict, "version");
            string marker = GetString(dict, "MARKER_IDE_MAIN_HOOK");
            if (string.IsNullOrEmpty(version) || string.IsNullOrEmpty(marker))
            {
                throw new InvalidOperationException("Embedded contract.json is missing version or MARKER_IDE_MAIN_HOOK.");
            }
            return new ContractInfo { Version = version, MarkerIdeMainHook = marker };
        }

        public static byte[] ReadEmbeddedAsset(string fileName)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (Stream stream = asm.GetManifestResourceStream(ResourcePrefix + fileName))
            {
                if (stream == null)
                {
                    throw new FileNotFoundException($"Missing embedded asset: {fileName}");
                }
                using (var ms = new MemoryStream())
                {
                    stream.CopyTo(ms);
                    return ms.ToArray();
                }
            }
        }

        public static string FindIdeDir()
        {
            string envDir = Environment.GetEnvironmentVariable("ANTIGRAVITY_IDE_DIR");
            if (!string.IsNullOrWhiteSpace(envDir) && File.Exists(Path.Combine(envDir, "Antigravity IDE.exe")))
            {
                return Path.GetFullPath(envDir);
            }

            string envCmd = Environment.GetEnvironmentVariable("ANTIGRAVITY_IDE_CMD");
            if (!string.IsNullOrWhiteSpace(envCmd))
            {
                string parent = Path.GetDirectoryName(envCmd);
                if (!string.IsNullOrEmpty(parent) && File.Exists(Path.Combine(parent, "Antigravity IDE.exe")))
                {
                    return Path.GetFullPath(parent);
                }
                string grandParent = parent == null ? null : Path.GetFullPath(Path.Combine(parent, ".."));
                if (!string.IsNullOrEmpty(grandParent) && File.Exists(Path.Combine(grandParent, "Antigravity IDE.exe")))
                {
                    return grandParent;
                }
            }

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);

            var candidates = new List<string>
            {
                Path.Combine(localAppData, "Programs", "Antigravity IDE"),
                Path.Combine(localAppData, "Programs", "antigravity-ide"),
                Path.Combine(programFiles, "Antigravity IDE"),
                Path.Combine(programFilesX86, "Antigravity IDE"),
            };

            foreach (char drive in new[] { 'C', 'D', 'E', 'F' })
            {
                candidates.Add($@"{drive}:\Programs\Antigravity IDE");
            }

            foreach (string dir in candidates)
            {
                if (!string.IsNullOrEmpty(dir) && File.Exists(Path.Combine(dir, "Antigravity IDE.exe")))
                {
                    return Path.GetFullPath(dir);
                }
            }

            return null;
        }

        public static bool IsIdeRunning(string installDir)
        {
            string expectedExe = Path.GetFullPath(Path.Combine(installDir, "Antigravity IDE.exe"));
            foreach (Process proc in Process.GetProcessesByName("Antigravity IDE"))
            {
                try
                {
                    string exePath = proc.MainModule?.FileName;
                    if (string.IsNullOrEmpty(exePath) ||
                        string.Equals(Path.GetFullPath(exePath), expectedExe, StringComparison.OrdinalIgnoreCase))
                    {
                        return true;
                    }
                }
                catch
                {
                    // If MainModule cannot be queried (e.g. elevated process), assume it may match.
                    return true;
                }
                finally
                {
                    proc.Dispose();
                }
            }
            return false;
        }

        public static IdeInspection Inspect(string installDir, ContractInfo contract)
        {
            var result = new IdeInspection { InstallDir = installDir ?? string.Empty };
            if (string.IsNullOrWhiteSpace(installDir) || !Directory.Exists(installDir))
            {
                result.Error = "未找到 Antigravity IDE 安装目录，请手动选择。";
                return result;
            }

            try
            {
                TargetContext ctx = ReadTarget(installDir, contract);
                result.InstallDir = ctx.InstallDir;
                result.IsValid = true;
                result.HasBackup = ctx.HasBackup;
                result.IsPatched = BytesEqual(ctx.Current, ctx.Patched);
                result.IsRunning = IsIdeRunning(ctx.InstallDir);
            }
            catch (Exception ex)
            {
                result.Error = ex.Message;
            }
            return result;
        }

        public static PatchResult Install(string installDir, ContractInfo contract, Action<string> log = null)
        {
            TargetContext target = ReadTarget(installDir, contract);
            var assets = AssetNames.Select(name => new KeyValuePair<string, byte[]>(name, ReadEmbeddedAsset(name))).ToList();

            if (!target.HasBackup && AssetNames.Any(name => File.Exists(Path.Combine(target.TargetAssets, name))))
            {
                throw new InvalidOperationException("Unowned Token Stats assets exist without a pristine backup; refusing to overwrite them.");
            }

            if (IsIdeRunning(target.InstallDir))
            {
                throw new InvalidOperationException("Close Antigravity IDE before installing or removing Token Stats.");
            }

            bool backupCreated = false;
            if (!target.HasBackup)
            {
                File.Copy(target.MainPath, target.BackupPath, overwrite: false);
                backupCreated = true;
                log?.Invoke($"已备份原始入口: {target.BackupPath}");
            }

            Directory.CreateDirectory(target.TargetAssets);
            foreach (var item in assets)
            {
                WriteAtomic(Path.Combine(target.TargetAssets, item.Key), item.Value);
            }
            log?.Invoke($"已写入 {assets.Count} 个运行资产到 {target.TargetAssets}");

            if (!BytesEqual(target.Current, target.Patched))
            {
                WriteAtomic(target.MainPath, target.Patched);
                log?.Invoke($"已注入入口: {target.MainPath}");
            }
            else
            {
                log?.Invoke("入口补丁已存在，仅更新运行资产。");
            }

            return new PatchResult { InstallDir = target.InstallDir, BackupCreated = backupCreated };
        }

        public static PatchResult Uninstall(string installDir, ContractInfo contract, Action<string> log = null)
        {
            TargetContext target = ReadTarget(installDir, contract);

            if (IsIdeRunning(target.InstallDir))
            {
                throw new InvalidOperationException("Close Antigravity IDE before installing or removing Token Stats.");
            }

            if (!target.HasBackup)
            {
                log?.Invoke("未找到原始备份，无需还原。");
                return new PatchResult { InstallDir = target.InstallDir, Restored = false };
            }

            if (!BytesEqual(target.Current, target.Pristine))
            {
                WriteAtomic(target.MainPath, target.Pristine);
                log?.Invoke($"已按字节还原原始入口: {target.MainPath}");
            }

            foreach (string name in AssetNames)
            {
                string file = Path.Combine(target.TargetAssets, name);
                if (File.Exists(file))
                {
                    File.Delete(file);
                }
            }

            if (Directory.Exists(target.TargetAssets) && !Directory.EnumerateFileSystemEntries(target.TargetAssets).Any())
            {
                Directory.Delete(target.TargetAssets);
            }

            log?.Invoke("已移除 Token Stats 运行资产（保留原始备份文件）。");
            return new PatchResult { InstallDir = target.InstallDir, Restored = true };
        }

        private sealed class TargetContext
        {
            public string InstallDir;
            public string MainPath;
            public string BackupPath;
            public string TargetAssets;
            public byte[] Current;
            public byte[] Pristine;
            public byte[] Patched;
            public bool HasBackup;
        }

        private static TargetContext ReadTarget(string selectedDir, ContractInfo contract)
        {
            if (string.IsNullOrWhiteSpace(selectedDir))
            {
                throw new InvalidOperationException("Antigravity IDE was not found. Please select the installation folder.");
            }

            string installDir = Path.GetFullPath(selectedDir.Trim());
            string appDir = Path.Combine(installDir, "resources", "app");
            string manifestPath = Path.Combine(appDir, "package.json");
            if (!File.Exists(manifestPath))
            {
                throw new InvalidOperationException($"Expected Antigravity IDE at {installDir} (missing resources\\app\\package.json).");
            }

            var manifest = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(manifestPath, Encoding.UTF8));
            if (GetString(manifest, "name") != "Antigravity IDE" ||
                GetString(manifest, "main") != "./out/main.js" ||
                GetString(manifest, "type") != "module")
            {
                throw new InvalidOperationException("Expected Antigravity IDE with an ES-module ./out/main.js; refusing to patch another app.");
            }

            string mainPath = Path.Combine(appDir, "out", "main.js");
            string backupPath = mainPath + ".antitoken-backup";
            string targetAssets = Path.Combine(appDir, "out", "antitoken");

            ValidatePathType(mainPath, expectDirectory: false);
            ValidatePathType(backupPath, expectDirectory: false);
            ValidatePathType(targetAssets, expectDirectory: true);
            foreach (string name in AssetNames)
            {
                ValidatePathType(Path.Combine(targetAssets, name), expectDirectory: false);
            }

            if (!File.Exists(mainPath))
            {
                throw new FileNotFoundException($"Missing IDE main entry: {mainPath}");
            }

            byte[] current = File.ReadAllBytes(mainPath);
            bool hasBackup = File.Exists(backupPath);
            byte[] pristine = hasBackup ? File.ReadAllBytes(backupPath) : current;

            byte[] markerBytes = Encoding.UTF8.GetBytes(contract.MarkerIdeMainHook);
            byte[] loaderImportBytes = Encoding.UTF8.GetBytes("./antitoken/loader.cjs");
            if (ContainsBytes(pristine, markerBytes) || ContainsBytes(pristine, loaderImportBytes))
            {
                throw new InvalidOperationException("The pristine backup is missing or already patched; refusing to overwrite it.");
            }

            byte[] hookBytes = Encoding.UTF8.GetBytes($"// {contract.MarkerIdeMainHook}\nimport './antitoken/loader.cjs';\n");
            byte[] patched = ConcatBytes(hookBytes, pristine);

            if (!BytesEqual(current, pristine) && !BytesEqual(current, patched))
            {
                throw new InvalidOperationException("main.js differs from both the pristine backup and the expected patch. Preserve the foreign changes first.");
            }

            return new TargetContext
            {
                InstallDir = installDir,
                MainPath = mainPath,
                BackupPath = backupPath,
                TargetAssets = targetAssets,
                Current = current,
                Pristine = pristine,
                Patched = patched,
                HasBackup = hasBackup
            };
        }

        private static void ValidatePathType(string path, bool expectDirectory)
        {
            bool existsFile = File.Exists(path);
            bool existsDir = Directory.Exists(path);
            if (!existsFile && !existsDir) return;

            FileAttributes attrs = File.GetAttributes(path);
            bool isReparse = (attrs & FileAttributes.ReparsePoint) != 0;
            if (isReparse || (expectDirectory ? !existsDir : !existsFile))
            {
                throw new InvalidOperationException($"Refusing to modify an unexpected file type: {path}");
            }
        }

        private static void WriteAtomic(string destination, byte[] bytes)
        {
            string tempPath = destination + ".antitoken-tmp";
            using (var fs = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                fs.Write(bytes, 0, bytes.Length);
                fs.Flush(true);
            }
            try
            {
                if (File.Exists(destination))
                {
                    File.Replace(tempPath, destination, null);
                }
                else
                {
                    File.Move(tempPath, destination);
                }
            }
            finally
            {
                if (File.Exists(tempPath))
                {
                    try { File.Delete(tempPath); } catch { }
                }
            }
        }

        private static string GetString(Dictionary<string, object> dict, string key)
        {
            if (dict != null && dict.TryGetValue(key, out object val) && val is string s) return s;
            return null;
        }

        private static byte[] ConcatBytes(byte[] a, byte[] b)
        {
            byte[] result = new byte[a.Length + b.Length];
            Buffer.BlockCopy(a, 0, result, 0, a.Length);
            Buffer.BlockCopy(b, 0, result, a.Length, b.Length);
            return result;
        }

        private static bool BytesEqual(byte[] a, byte[] b)
        {
            if (a.Length != b.Length) return false;
            for (int i = 0; i < a.Length; i++)
            {
                if (a[i] != b[i]) return false;
            }
            return true;
        }

        private static bool ContainsBytes(byte[] haystack, byte[] needle)
        {
            if (needle.Length == 0 || needle.Length > haystack.Length) return false;
            int limit = haystack.Length - needle.Length;
            for (int i = 0; i <= limit; i++)
            {
                bool match = true;
                for (int j = 0; j < needle.Length; j++)
                {
                    if (haystack[i + j] != needle[j])
                    {
                        match = false;
                        break;
                    }
                }
                if (match) return true;
            }
            return false;
        }
    }
}
