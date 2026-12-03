using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using AntiTokenSetup.Models;

namespace AntiTokenSetup.Services
{
    public static class PreferencesStore
    {
        public static string GetPreferencesPath(string overridePath = null)
        {
            if (!string.IsNullOrWhiteSpace(overridePath))
            {
                return overridePath.Trim();
            }

            string envPath = Environment.GetEnvironmentVariable("ANTIGRAVITY_PREFS_PATH");
            if (!string.IsNullOrWhiteSpace(envPath))
            {
                return envPath.Trim();
            }

            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localAppData, "AntiToken", "preferences.json");
        }

        private static Dictionary<string, object> ReadRootObject(string prefsPath)
        {
            try
            {
                if (string.IsNullOrWhiteSpace(prefsPath) || !File.Exists(prefsPath))
                {
                    return new Dictionary<string, object>(StringComparer.Ordinal);
                }

                string raw = File.ReadAllText(prefsPath, Encoding.UTF8);
                if (string.IsNullOrWhiteSpace(raw))
                {
                    return new Dictionary<string, object>(StringComparer.Ordinal);
                }

                return JsonHelper.DeserializeObject(raw);
            }
            catch
            {
                return new Dictionary<string, object>(StringComparer.Ordinal);
            }
        }

        private static string NormalizeProxyHost(string host)
        {
            return string.IsNullOrWhiteSpace(host) ? "127.0.0.1" : host.Trim();
        }

        private static string NormalizeProxyType(string type)
        {
            return string.Equals(type?.Trim(), "http", StringComparison.OrdinalIgnoreCase) ? "http" : "socks5";
        }

        private static int ClampPort(int port)
        {
            if (port <= 0) return 0;
            return port > 65535 ? 65535 : port;
        }

        public static InstallerPreferences LoadInstallerPreferences(string overridePath = null)
        {
            string prefsPath = GetPreferencesPath(overridePath);
            var root = ReadRootObject(prefsPath);
            var installerObj = JsonHelper.GetObject(root, "installer");
            if (installerObj == null)
            {
                return null;
            }

            int rawPort = JsonHelper.GetInt(installerObj, "proxyPort", 7890);
            int port = rawPort >= 1 && rawPort <= 65535 ? rawPort : 7890;

            return new InstallerPreferences
            {
                ZhPack = JsonHelper.GetBool(installerObj, "zhPack", false),
                StatusBar = JsonHelper.GetBool(installerObj, "statusBar", false),
                EnableProxy = JsonHelper.GetBool(installerObj, "enableProxy", false),
                ProxyHost = NormalizeProxyHost(JsonHelper.GetString(installerObj, "proxyHost", "127.0.0.1")),
                ProxyPort = port,
                ProxyType = NormalizeProxyType(JsonHelper.GetString(installerObj, "proxyType", "socks5")),
                LaunchAfter = JsonHelper.GetBool(installerObj, "launchAfter", true),
                LastInstallDir = JsonHelper.GetString(installerObj, "lastInstallDir", "") ?? ""
            };
        }

        public static void SaveInstallerPreferences(InstallerPreferences prefs, string overridePath = null)
        {
            if (prefs == null) return;

            string prefsPath = GetPreferencesPath(overridePath);
            string dir = Path.GetDirectoryName(prefsPath);
            if (!string.IsNullOrEmpty(dir))
            {
                Directory.CreateDirectory(dir);
            }

            var root = ReadRootObject(prefsPath);
            int safePort = prefs.ProxyPort >= 1 && prefs.ProxyPort <= 65535 ? prefs.ProxyPort : 7890;
            root["installer"] = new Dictionary<string, object>(StringComparer.Ordinal)
            {
                ["zhPack"] = prefs.ZhPack,
                ["statusBar"] = prefs.StatusBar,
                ["enableProxy"] = prefs.EnableProxy,
                ["proxyHost"] = NormalizeProxyHost(prefs.ProxyHost),
                ["proxyPort"] = safePort,
                ["proxyType"] = NormalizeProxyType(prefs.ProxyType),
                ["launchAfter"] = prefs.LaunchAfter,
                ["lastInstallDir"] = prefs.LastInstallDir ?? ""
            };

            string tempPath = $"{prefsPath}.tmp.{Environment.TickCount}.{Guid.NewGuid():N}";
            string json = JsonHelper.SerializePretty(root);
            try
            {
                File.WriteAllText(tempPath, json, new UTF8Encoding(false));
                if (File.Exists(prefsPath))
                {
                    try
                    {
                        File.Replace(tempPath, prefsPath, null);
                    }
                    catch
                    {
                        File.Copy(tempPath, prefsPath, overwrite: true);
                    }
                }
                else
                {
                    try
                    {
                        File.Move(tempPath, prefsPath);
                    }
                    catch
                    {
                        File.Copy(tempPath, prefsPath, overwrite: true);
                    }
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

        public static InstallerCheckboxState ResolveCheckboxDefaults(DesktopInstallInfo install, InstallerPreferences saved)
        {
            bool hasDiskProxy = install != null && install.ProxyInstalled;
            int diskPort = hasDiskProxy ? ClampPort(install.ExistingProxyPort) : 0;
            int savedPort = saved != null ? ClampPort(saved.ProxyPort) : 0;

            string resolvedHost = "127.0.0.1";
            int resolvedPort = 0;
            string resolvedType = "socks5";

            if (diskPort > 0)
            {
                resolvedHost = NormalizeProxyHost(install.ExistingProxyHost);
                resolvedPort = diskPort;
                resolvedType = NormalizeProxyType(install.ExistingProxyType);
            }
            else if (savedPort > 0)
            {
                resolvedHost = NormalizeProxyHost(saved.ProxyHost);
                resolvedPort = savedPort;
                resolvedType = NormalizeProxyType(saved.ProxyType);
            }

            if (install != null && install.IsPatched)
            {
                return new InstallerCheckboxState
                {
                    ZhPack = install.ZhPackInstalled,
                    StatusBar = install.StatusBarInstalled,
                    EnableProxy = hasDiskProxy,
                    ProxyHost = resolvedHost,
                    ProxyPort = resolvedPort,
                    ProxyType = resolvedType,
                    LaunchAfter = saved?.LaunchAfter ?? true,
                    DetectedFromDisk = install.ZhPackInstalled || install.StatusBarInstalled || hasDiskProxy,
                    RestoredFromSaved = false
                };
            }

            if (saved != null)
            {
                return new InstallerCheckboxState
                {
                    ZhPack = saved.ZhPack,
                    StatusBar = saved.StatusBar,
                    EnableProxy = hasDiskProxy || saved.EnableProxy,
                    ProxyHost = resolvedHost,
                    ProxyPort = resolvedPort,
                    ProxyType = resolvedType,
                    LaunchAfter = saved.LaunchAfter,
                    DetectedFromDisk = hasDiskProxy,
                    RestoredFromSaved = saved.ZhPack || saved.StatusBar || saved.EnableProxy
                };
            }

            return new InstallerCheckboxState
            {
                ZhPack = false,
                StatusBar = false,
                EnableProxy = hasDiskProxy,
                ProxyHost = resolvedHost,
                ProxyPort = resolvedPort,
                ProxyType = resolvedType,
                LaunchAfter = true,
                DetectedFromDisk = hasDiskProxy,
                RestoredFromSaved = false
            };
        }
    }
}
