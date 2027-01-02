using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;

internal static class Program
{
    [DllImport("kernel32.dll")]
    private static extern IntPtr GetConsoleWindow();

    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private const int LifetimeMs = 90000;

    private static void ReportPid(string name, int pid)
    {
        File.WriteAllText(name + ".next", pid.ToString());
        File.Move(name + ".next", name);
    }

    private static int Main(string[] args)
    {
        if (args.Length == 0) return 2;
        switch (args[0])
        {
            case "--version":
                Console.WriteLine("2.1.286 (Claude Code)");
                return 0;
            case "dump":
                var env = new SortedDictionary<string, string>();
                foreach (DictionaryEntry pair in Environment.GetEnvironmentVariables())
                    env.Add((string)pair.Key, (string)pair.Value);
                Console.WriteLine(Json.Serialize(new { args, env, console = GetConsoleWindow() != IntPtr.Zero }));
                return 0;
            case "tree":
                int rank;
                if (args.Length != 2 || !Int32.TryParse(args[1], out rank) || rank < 0 || rank > 2) return 2;
                ReportPid("pid-" + rank, Process.GetCurrentProcess().Id);
                if (File.Exists("cancel")) return 0;
                if (rank < 2)
                {
                    var next = new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "tree " + (rank + 1))
                    {
                        UseShellExecute = false,
                        CreateNoWindow = true
                    };
                    using (var child = Process.Start(next)) ReportPid("start-" + (rank + 1), child.Id);
                }
                if (rank == 2) File.WriteAllText("ready", "ready");
                var time = Stopwatch.StartNew();
                for (int step = 0; step < LifetimeMs / 50 && time.ElapsedMilliseconds < LifetimeMs; step++)
                {
                    if (File.Exists("cancel")) return 0;
                    if (rank == 0 && File.Exists("write-output"))
                    {
                        File.Delete("write-output");
                        Console.WriteLine(new string(' ', 70000));
                    }
                    Thread.Sleep(50);
                }
                return 0;
            default:
                return 2;
        }
    }
}
