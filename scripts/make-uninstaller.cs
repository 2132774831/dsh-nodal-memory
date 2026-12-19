// 本地记忆 · 卸载程序 (uninstall.exe)
//
// 为什么要单独一个 exe：
//   Windows「设置 → 应用」里的卸载按钮靠卸载注册表项里的 UninstallString 指向它。
//   安装器只解压文件、建快捷方式，从来没写过卸载注册表项，所以系统列表里根本看不到本应用。
//
// 静态编译（见 build-dist.mjs）：
//   csc /target:winexe /out:uninstall.exe /r:System.Windows.Forms.dll /r:System.Drawing.dll
//       /r:System.Management.dll make-uninstaller.cs
//
// 用法：
//   uninstall.exe              弹出确认窗口（可勾选是否同时删数据）
//   uninstall.exe /silent      静默卸载，保留数据
//   uninstall.exe /silent /purge   静默卸载，同时删除数据
//
// 安全约定：
//   · 只删「指向本安装目录」的快捷方式（别人装的快捷方式不碰）
//   · 数据默认保留；勾选后也只删 ~/.dsh 下属于本应用的固定文件名
//   · 安装目录用延迟 cmd 删除（uninstall.exe 自己正在运行，无法立即删自己）

using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Reflection;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

internal static class UninstallCore
{
    public const string UninstallKey = @"Software\Microsoft\Windows\CurrentVersion\Uninstall\dsh-local-memory";

    public static string ExeDir
    {
        get
        {
            try
            {
                string p = Assembly.GetExecutingAssembly().Location;
                if (!string.IsNullOrEmpty(p)) return Path.GetDirectoryName(p);
            }
            catch { }
            return Directory.GetCurrentDirectory();
        }
    }

    public static string DshHome
    {
        get
        {
            string env = Environment.GetEnvironmentVariable("DSH_HOME");
            if (!string.IsNullOrEmpty(env)) return env;
            return Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".dsh");
        }
    }

    // ---------------------------------------------------------------- 进程

    static bool PathStartsWith(string path, string root)
    {
        if (string.IsNullOrEmpty(path) || string.IsNullOrEmpty(root)) return false;
        return path.StartsWith(root.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase)
            || path.Equals(root.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
    }

    static void KillProcesses()
    {
        // 1) 本目录的 MemoryApp / LocalMemory
        foreach (string name in new string[] { "MemoryApp", "LocalMemory" })
        {
            foreach (Process p in Process.GetProcessesByName(name))
            {
                try
                {
                    string path = p.MainModule.FileName;
                    if (PathStartsWith(path, ExeDir)) p.Kill();
                }
                catch { }
            }
        }

        // 2) 由本目录拉起的 node server.mjs（MemoryApp 被杀后子进程不会自动死）
        try
        {
            using (var searcher = new ManagementObjectSearcher(
                "SELECT ProcessId, CommandLine FROM Win32_Process WHERE Name='node.exe'"))
            {
                foreach (ManagementObject o in searcher.Get())
                {
                    string cmd = Convert.ToString(o["CommandLine"]) ?? "";
                    if (cmd.IndexOf(ExeDir, StringComparison.OrdinalIgnoreCase) >= 0
                        && cmd.IndexOf("server.mjs", StringComparison.OrdinalIgnoreCase) >= 0)
                    {
                        try { Process.GetProcessById(Convert.ToInt32(o["ProcessId"])).Kill(); } catch { }
                    }
                }
            }
        }
        catch { }
    }

    // ---------------------------------------------------------------- 快捷方式

    static string LnkTarget(string path)
    {
        try
        {
            Type t = Type.GetTypeFromProgID("WScript.Shell");
            if (t == null) return null;
            object sh = Activator.CreateInstance(t);
            object sc = t.InvokeMember("CreateShortcut", BindingFlags.InvokeMethod, null, sh,
                new object[] { path });
            return Convert.ToString(sc.GetType().InvokeMember("TargetPath",
                BindingFlags.GetProperty, null, sc, null));
        }
        catch { return null; }
    }

    static void RemoveShortcuts()
    {
        string desktop = Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory);
        string startup = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData),
            @"Microsoft\Windows\Start Menu\Programs\Startup");
        string[] links = new string[]
        {
            Path.Combine(desktop, "本地记忆.lnk"),
            Path.Combine(desktop, "本地记忆-退出.lnk"),
            Path.Combine(startup, "本地记忆.lnk"),
        };
        foreach (string l in links)
        {
            try
            {
                if (!File.Exists(l)) continue;
                string target = LnkTarget(l);
                if (target != null && PathStartsWith(target, ExeDir)) File.Delete(l);
            }
            catch { }
        }
    }

    // ---------------------------------------------------------------- 数据

    static void PurgeData()
    {
        string dsh = DshHome;
        if (!Directory.Exists(dsh)) return;
        string[] files = new string[]
        {
            "dsh-local-memory.db", "dsh-local-memory.db-wal", "dsh-local-memory.db-shm",
            "dsh-local-memory.v2-config.json", "dsh-local-memory-config.json", "dsh-local-memory.json",
        };
        foreach (string f in files)
        {
            try { File.Delete(Path.Combine(dsh, f)); } catch { }
        }
        foreach (string d in new string[] { "media", "local-memory" })
        {
            try
            {
                string p = Path.Combine(dsh, d);
                if (Directory.Exists(p)) Directory.Delete(p, true);
            }
            catch { }
        }
    }

    // ---------------------------------------------------------------- 安装目录

    static void ScheduleDirectoryRemoval(string dir)
    {
        try
        {
            // 用 ping 当 sleep（timeout 命令在没有控制台时可能失败）
            string arg = "/c ping 127.0.0.1 -n 3 >nul & rmdir /s /q \"" + dir + "\"";
            ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", arg);
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.WindowStyle = ProcessWindowStyle.Hidden;
            Process.Start(psi);
        }
        catch { }
    }

    public static bool DoUninstall(bool purge)
    {
        try
        {
            KillProcesses();
            Thread.Sleep(700);
            RemoveShortcuts();
            try { Registry.CurrentUser.DeleteSubKeyTree(UninstallKey, false); } catch { }
            if (purge) PurgeData();
            ScheduleDirectoryRemoval(ExeDir);
            return true;
        }
        catch (Exception e)
        {
            try
            {
                File.WriteAllText(Path.Combine(Path.GetTempPath(), "lm-uninstall-error.log"),
                    DateTime.Now.ToString("s") + "  " + e.ToString());
            }
            catch { }
            return false;
        }
    }
}

internal sealed class UninstallForm : Form
{
    private readonly CheckBox purgeBox;
    private readonly Button uninstallBtn;
    private readonly Button cancelBtn;

    public UninstallForm()
    {
        Text = "卸载 本地记忆";
        ClientSize = new Size(500, 285);
        StartPosition = FormStartPosition.CenterScreen;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        Font = new Font("Microsoft YaHei UI", 9.5f);

        Label title = new Label();
        title.Text = "卸载 本地记忆";
        title.Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold);
        title.AutoSize = true;
        title.Location = new Point(24, 18);
        Controls.Add(title);

        Label where = new Label();
        where.Text = "安装位置：" + UninstallCore.ExeDir;
        where.ForeColor = Color.Gray;
        where.AutoSize = false;
        where.Location = new Point(26, 58);
        where.Size = new Size(450, 22);
        Controls.Add(where);

        Label desc = new Label();
        desc.Text = "将删除程序文件、桌面与开机启动快捷方式，并移除系统的卸载登记。";
        desc.AutoSize = false;
        desc.Location = new Point(26, 86);
        desc.Size = new Size(450, 22);
        Controls.Add(desc);

        purgeBox = new CheckBox();
        purgeBox.Text = "同时删除我的记忆数据（数据库、图片、设置）";
        purgeBox.Location = new Point(26, 124);
        purgeBox.AutoSize = true;
        purgeBox.Checked = false;
        Controls.Add(purgeBox);

        Label hint = new Label();
        hint.Text = "不勾选则保留数据，下次重装后记忆还在。";
        hint.ForeColor = Color.Gray;
        hint.AutoSize = true;
        hint.Location = new Point(46, 150);
        Controls.Add(hint);

        uninstallBtn = new Button();
        uninstallBtn.Text = "卸载";
        uninstallBtn.Location = new Point(286, 222);
        uninstallBtn.Size = new Size(90, 32);
        uninstallBtn.Click += delegate { DoClick(); };
        Controls.Add(uninstallBtn);

        cancelBtn = new Button();
        cancelBtn.Text = "取消";
        cancelBtn.Location = new Point(386, 222);
        cancelBtn.Size = new Size(90, 32);
        cancelBtn.DialogResult = DialogResult.Cancel;
        Controls.Add(cancelBtn);

        AcceptButton = uninstallBtn;
        CancelButton = cancelBtn;
    }

    void DoClick()
    {
        bool purge = purgeBox.Checked;
        if (MessageBox.Show(
                purge
                    ? "确定卸载并删除全部记忆数据吗？此操作不可恢复。"
                    : "确定卸载 本地记忆 吗？（记忆数据会保留）",
                "卸载 本地记忆", MessageBoxButtons.YesNo, MessageBoxIcon.Question)
            != DialogResult.Yes) return;

        uninstallBtn.Enabled = false;
        cancelBtn.Enabled = false;
        Application.DoEvents();

        bool ok = UninstallCore.DoUninstall(purge);
        if (ok)
        {
            MessageBox.Show("卸载完成。\n\n程序文件将在后台删除。\n" + (purge ? "记忆数据已删除。" : "记忆数据已保留在 " + UninstallCore.DshHome),
                "本地记忆", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        else
        {
            MessageBox.Show("卸载过程中出错，请查看 %TEMP%\\lm-uninstall-error.log。",
                "本地记忆", MessageBoxButtons.OK, MessageBoxIcon.Error);
        }
        Close();
    }
}

internal static class Program
{
    [STAThread]
    static void Main(string[] args)
    {
        bool silent = false;
        bool purge = false;
        foreach (string a in args)
        {
            if (a.Equals("/silent", StringComparison.OrdinalIgnoreCase)) silent = true;
            if (a.Equals("/purge", StringComparison.OrdinalIgnoreCase)) purge = true;
        }
        if (silent)
        {
            Environment.Exit(UninstallCore.DoUninstall(purge) ? 0 : 1);
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Application.Run(new UninstallForm());
    }
}
