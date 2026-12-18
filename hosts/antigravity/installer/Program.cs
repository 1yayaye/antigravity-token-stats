using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using AntiTokenSetup.Models;
using AntiTokenSetup.Services;
using AntiTokenSetup.UI;

namespace AntiTokenSetup
{
    internal static class Program
    {
        private const int ATTACH_PARENT_PROCESS = -1;
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AttachConsole(int dwProcessId);

        [STAThread]
        static int Main(string[] args)
        {
            AppContext.SetSwitch("Switch.System.IO.UseLegacyPathHandling", false);
            AppContext.SetSwitch("Switch.System.IO.BlockLongPaths", false);

            var contract = EmbeddedAssets.LoadContract();

            if (HasCliAction(args))
            {
                if (!Console.IsOutputRedirected)
                {
                    AttachConsole(ATTACH_PARENT_PROCESS);
                }
                return RunCli(args, contract);
            }

            try
            {
                if (Environment.OSVersion.Version.Major >= 10)
                {
                    SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
                }
            }
            catch { }

            string initialDir = GetArgValue(args, "--dir");
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new MainForm(contract, initialDir));
            return 0;
        }

        private static bool HasCliAction(string[] args)
        {
            foreach (string a in args)
            {
                if (a == "--no-gui" || a == "--help" || a == "-h" ||
                    a == "--detect-proxies" || a == "--test-proxy" || a == "--reapply" ||
                    a == "--patch-dir" || a.StartsWith("--patch-dir=", StringComparison.Ordinal) ||
                    a == "--unpatch-dir" || a.StartsWith("--unpatch-dir=", StringComparison.Ordinal) ||
                    a == "--inspect-dir" || a.StartsWith("--inspect-dir=", StringComparison.Ordinal) ||
                    a == "--verify-asar" || a.StartsWith("--verify-asar=", StringComparison.Ordinal))
                {
                    return true;
                }
            }
            return false;
        }

        private static int RunCli(string[] args, ContractData contract)
        {
            try
            {
                string prefsOverride = GetArgValue(args, "--prefs");

                if (HasFlag(args, "--help") || HasFlag(args, "-h"))
                {
                    Console.WriteLine("AntiTokenSetup CLI Usage:");
                    Console.WriteLine("  --patch-dir <resourcesDir> [--no-proxy] [--no-zh-pack] [--no-status-bar] [--proxy-host <host>] [--proxy-port <port>] [--proxy-type <socks5|http>] [--kill] [--min-asar-size <bytes>] [--dev-bundle <path>] [--skip-dev-redirect] [--prefs <path>] --no-gui");
                    Console.WriteLine("  --reapply [--patch-dir <resourcesDir> | --dir <appDir>] [--kill] [--launch] [--min-asar-size <bytes>] [--dev-bundle <path>] [--skip-dev-redirect] [--prefs <path>] --no-gui");
                    Console.WriteLine("  --unpatch-dir <resourcesDir> [--no-proxy] [--kill] [--dev-bundle <path>] [--skip-dev-redirect] --no-gui");
                    Console.WriteLine("  --inspect-dir <appOrResourcesDir> [--prefs <path>]");
                    Console.WriteLine("  --verify-asar <asarPath> [--require-patched]");
                    Console.WriteLine("  --detect-proxies");
                    Console.WriteLine("  --test-proxy [--proxy-host <host>] --proxy-port <port> [--proxy-type <socks5|http>]");
                    return 0;
                }

                if (HasFlag(args, "--test-proxy"))
                {
                    string host = GetArgValue(args, "--proxy-host") ?? "127.0.0.1";
                    int port = 7890;
                    string portArg = GetArgValue(args, "--proxy-port");
                    if (!string.IsNullOrEmpty(portArg)) int.TryParse(portArg, out port);
                    string type = GetArgValue(args, "--proxy-type") ?? "socks5";
                    var result = EnvironmentDetector.TestProxyAsync(host, port, type).GetAwaiter().GetResult();
                    var payload = new System.Collections.Generic.Dictionary<string, object>
                    {
                        ["ok"] = result.Ok,
                        ["message"] = result.Message,
                        ["connectLatencyMs"] = result.ConnectLatencyMs,
                        ["totalLatencyMs"] = result.TotalLatencyMs
                    };
                    Console.WriteLine(JsonHelper.SerializeCompact(payload));
                    return result.Ok ? 0 : 1;
                }

                if (HasFlag(args, "--detect-proxies"))
                {
                    int extraPort = 0;
                    string portArg = GetArgValue(args, "--proxy-port");
                    if (!string.IsNullOrEmpty(portArg)) int.TryParse(portArg, out extraPort);
                    var proxies = EnvironmentDetector.DetectLocalProxiesAsync(extraPort).GetAwaiter().GetResult();
                    var payload = new System.Collections.Generic.List<System.Collections.Generic.Dictionary<string, object>>();
                    foreach (var p in proxies)
                    {
                        payload.Add(new System.Collections.Generic.Dictionary<string, object>
                        {
                            ["port"] = p.Port,
                            ["host"] = p.Host,
                            ["socks5"] = p.SupportsSocks5,
                            ["http"] = p.SupportsHttp,
                            ["pid"] = p.Pid,
                            ["processName"] = p.ProcessName,
                            ["isSystemProxy"] = p.IsSystemProxy,
                            ["isExistingConfig"] = p.IsExistingConfig
                        });
                    }
                    Console.WriteLine(JsonHelper.SerializeCompact(payload));
                    return 0;
                }

                string inspectDir = GetArgValue(args, "--inspect-dir");
                if (!string.IsNullOrEmpty(inspectDir))
                {
                    var info = EnvironmentDetector.InspectDesktopDirectory(inspectDir, "CLI", contract);
                    var saved = PreferencesStore.LoadInstallerPreferences(prefsOverride);
                    var rec = PreferencesStore.ResolveCheckboxDefaults(info, saved);
                    var payload = new System.Collections.Generic.Dictionary<string, object>
                    {
                        ["rootDir"] = info.RootDir,
                        ["hasAsar"] = info.HasAsar,
                        ["isPatched"] = info.IsPatched,
                        ["hasBackup"] = info.HasBackup,
                        ["proxyInstalled"] = info.ProxyInstalled,
                        ["zhPackInstalled"] = info.ZhPackInstalled,
                        ["recommended"] = new System.Collections.Generic.Dictionary<string, object>
                        {
                            ["zhPack"] = rec.ZhPack,
                            ["enableProxy"] = rec.EnableProxy,
                            ["proxyHost"] = rec.ProxyHost,
                            ["proxyPort"] = rec.ProxyPort,
                            ["proxyType"] = rec.ProxyType,
                            ["launchAfter"] = rec.LaunchAfter,
                            ["restoredFromSaved"] = rec.RestoredFromSaved,
                            ["detectedFromDisk"] = rec.DetectedFromDisk
                        }
                    };
                    Console.WriteLine(JsonHelper.SerializeCompact(payload));
                    return 0;
                }

                string verifyAsar = GetArgValue(args, "--verify-asar");
                if (!string.IsNullOrEmpty(verifyAsar))
                {
                    bool requirePatched = HasFlag(args, "--require-patched");
                    // The zh-pack is conditional (--no-zh-pack installs lack it), so the
                    // standalone verifier does not require it; Patch enforces it against
                    // the caller's own option.
                    AsarPatcher.VerifyAsar(verifyAsar, contract, requirePatched, verifyAllHashes: true, requireZhPack: false);
                    Console.WriteLine($"OK: Verified ASAR integrity: {verifyAsar}");
                    return 0;
                }

                bool killRunning = HasFlag(args, "--kill");
                if (killRunning && EnvironmentDetector.IsAntigravityRunning())
                {
                    Console.WriteLine("Stopping running Antigravity.exe...");
                    EnvironmentDetector.StopAntigravityProcesses(5000);
                }

                bool noProxy = HasFlag(args, "--no-proxy");
                // Optional components default to on for CLI installs (the GUI checkboxes
                // default to unchecked), matching the proxy GUI/CLI asymmetry.
                bool noZhPack = HasFlag(args, "--no-zh-pack");
                bool skipDevRedirect = HasFlag(args, "--skip-dev-redirect");
                string devBundleOverride = GetArgValue(args, "--dev-bundle");

                string patchDir = GetArgValue(args, "--patch-dir");
                if (HasFlag(args, "--reapply"))
                {
                    var saved = PreferencesStore.LoadInstallerPreferences(prefsOverride);
                    if (saved == null)
                    {
                        Console.Error.WriteLine("ERROR: No saved installation preferences found.");
                        return 1;
                    }

                    long minSize = 3L * 1024 * 1024;
                    string minSizeArg = GetArgValue(args, "--min-asar-size");
                    if (!string.IsNullOrEmpty(minSizeArg) && long.TryParse(minSizeArg, out long parsedMin))
                    {
                        minSize = parsedMin;
                    }

                    string targetResourcesDir = null;
                    if (!string.IsNullOrEmpty(patchDir))
                    {
                        targetResourcesDir = EnvironmentDetector.NormalizeDirectoryPath(patchDir);
                    }
                    else
                    {
                        string dirArg = GetArgValue(args, "--dir");
                        if (!string.IsNullOrEmpty(dirArg))
                        {
                            targetResourcesDir = EnvironmentDetector.InspectDesktopDirectory(dirArg, "CLI", contract).ResourcesDir;
                        }
                        else if (!string.IsNullOrEmpty(saved.LastInstallDir))
                        {
                            var savedInfo = EnvironmentDetector.InspectDesktopDirectory(saved.LastInstallDir, "Saved", contract);
                            if (savedInfo.HasAsar)
                            {
                                targetResourcesDir = savedInfo.ResourcesDir;
                            }
                        }

                        if (string.IsNullOrEmpty(targetResourcesDir))
                        {
                            var installs = EnvironmentDetector.DetectDesktopInstallations(contract);
                            foreach (var item in installs)
                            {
                                if (item.HasAsar)
                                {
                                    targetResourcesDir = item.ResourcesDir;
                                    break;
                                }
                            }
                        }
                    }

                    if (string.IsNullOrEmpty(targetResourcesDir))
                    {
                        Console.Error.WriteLine("ERROR: Could not locate Antigravity resources directory.");
                        return 1;
                    }

                    var res = AsarPatcher.Patch(
                        targetResourcesDir,
                        contract,
                        minAsarSize: minSize,
                        skipDevRedirect: skipDevRedirect,
                        devBundleOverride: devBundleOverride,
                        includeZhPack: saved.ZhPack,
                        log: Console.WriteLine);

                    string rootDir = Path.GetDirectoryName(targetResourcesDir) ?? "";
                    if (saved.EnableProxy)
                    {
                        ProxyInstaller.Install(rootDir, saved.ProxyHost, saved.ProxyPort, saved.ProxyType, Console.WriteLine);
                    }

                    saved.LastInstallDir = rootDir;
                    if (ShouldPersistCliPreferences(prefsOverride, rootDir))
                    {
                        PreferencesStore.SaveInstallerPreferences(saved, prefsOverride);
                    }

                    if (HasFlag(args, "--launch"))
                    {
                        string exePath = Path.Combine(rootDir, "Antigravity.exe");
                        if (File.Exists(exePath))
                        {
                            Process.Start(new ProcessStartInfo
                            {
                                FileName = exePath,
                                WorkingDirectory = rootDir,
                                UseShellExecute = true
                            });
                        }
                    }

                    Console.WriteLine($"SUCCESS: Reapplied {res.AsarPath} ({res.SizeBytes} bytes, backupCreated={res.BackupCreated})");
                    return 0;
                }

                if (!string.IsNullOrEmpty(patchDir))
                {
                    string normalizedPatchDir = EnvironmentDetector.NormalizeDirectoryPath(patchDir);
                    long minSize = 3L * 1024 * 1024;
                    string minSizeArg = GetArgValue(args, "--min-asar-size");
                    if (!string.IsNullOrEmpty(minSizeArg) && long.TryParse(minSizeArg, out long parsedMin))
                    {
                        minSize = parsedMin;
                    }

                    var res = AsarPatcher.Patch(
                        normalizedPatchDir,
                        contract,
                        minAsarSize: minSize,
                        skipDevRedirect: skipDevRedirect,
                        devBundleOverride: devBundleOverride,
                        includeZhPack: !noZhPack,
                        log: Console.WriteLine);

                    var prevSaved = PreferencesStore.LoadInstallerPreferences(prefsOverride);
                    int port = prevSaved?.ProxyPort ?? 7890;
                    string portArg = GetArgValue(args, "--proxy-port");
                    if (!string.IsNullOrEmpty(portArg) && int.TryParse(portArg, out int p)) port = p;
                    string host = GetArgValue(args, "--proxy-host") ?? prevSaved?.ProxyHost ?? "127.0.0.1";
                    string type = GetArgValue(args, "--proxy-type") ?? prevSaved?.ProxyType ?? "socks5";
                    string rootDir = Path.GetDirectoryName(normalizedPatchDir) ?? "";

                    if (!noProxy)
                    {
                        ProxyInstaller.Install(rootDir, host, port, type, Console.WriteLine);
                    }

                    if (ShouldPersistCliPreferences(prefsOverride, rootDir))
                    {
                        PreferencesStore.SaveInstallerPreferences(new InstallerPreferences
                        {
                            ZhPack = !noZhPack,
                            EnableProxy = !noProxy,
                            ProxyHost = host,
                            ProxyPort = port,
                            ProxyType = type,
                            LaunchAfter = prevSaved?.LaunchAfter ?? true,
                            LastInstallDir = rootDir
                        }, prefsOverride);
                    }

                    Console.WriteLine($"SUCCESS: Patched {res.AsarPath} ({res.SizeBytes} bytes, backupCreated={res.BackupCreated})");
                    return 0;
                }

                string unpatchDir = GetArgValue(args, "--unpatch-dir");
                if (!string.IsNullOrEmpty(unpatchDir))
                {
                    string normalizedUnpatchDir = EnvironmentDetector.NormalizeDirectoryPath(unpatchDir);
                    var res = AsarPatcher.Unpatch(
                        normalizedUnpatchDir,
                        contract,
                        removeProxy: !noProxy,
                        skipDevRedirect: skipDevRedirect,
                        devBundleOverride: devBundleOverride,
                        log: Console.WriteLine);

                    Console.WriteLine($"SUCCESS: Unpatched (restored={res.Restored}, pristine={res.Pristine}, proxyRemoved={res.ProxyRemoved})");
                    return res.Pristine ? 0 : 1;
                }

                Console.Error.WriteLine("No CLI action specified. Use --help for usage.");
                return 1;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"ERROR: {ex.Message}");
                return 1;
            }
        }

        private static bool ShouldPersistCliPreferences(string prefsOverride, string rootDir)
        {
            if (!string.IsNullOrEmpty(prefsOverride) ||
                !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("ANTIGRAVITY_PREFS_PATH")))
            {
                return true;
            }
            return !string.IsNullOrEmpty(rootDir) && File.Exists(Path.Combine(rootDir, "Antigravity.exe"));
        }

        private static bool HasFlag(string[] args, string flag)
        {
            foreach (string a in args)
            {
                if (string.Equals(a, flag, StringComparison.OrdinalIgnoreCase)) return true;
            }
            return false;
        }

        private static string GetArgValue(string[] args, string name)
        {
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a.StartsWith(name + "=", StringComparison.OrdinalIgnoreCase))
                {
                    return a.Substring(name.Length + 1);
                }
                if (string.Equals(a, name, StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    return args[i + 1];
                }
            }
            return null;
        }
    }
}
