using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// An offline native executable substituted for the public agentapi in the desktop integration test.
class AgentApiFixture
{
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

    static void Append(string path, object row)
    {
        File.AppendAllText(path, Json.Serialize(row) + "\n", Utf8);
    }

    static int Main(string[] args)
    {
        if (args.Length < 2 || args[0] != "agentapi") return 2;
        if (args[1] == "--help")
        {
            Console.WriteLine("new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] <prompt>");
            Console.WriteLine("send-message [--title=<title>] <recipient_id> <content>");
            return 0;
        }
        if (args.Length == 3 && args[1] == "new-conversation" && args[2] == "--help")
        {
            Console.WriteLine("Usage: agentapi new-conversation [--model=<flash_lite|flash|pro|model_id>] [--title=<title>] <prompt>");
            return 0;
        }
        string root = Environment.GetEnvironmentVariable("TJD_ANTIGRAVITY_ROOT");
        if (String.IsNullOrEmpty(root) || !File.Exists(Path.Combine(root, "agentapi-synthetic-fixture"))) return 3;
        string command = args[1];
        string project = Environment.GetEnvironmentVariable("TJD_FIXTURE_PROJECT");
        Guid projectId;
        if (!Guid.TryParse(project, out projectId)) return 4;
        string title = null;
        string model = null;
        string conversation;
        if (command == "new-conversation") {
            if (args[args.Length - 2] != "--") return 4;
            for (int i = 2; i < args.Length - 2; ++i) {
                if (args[i].StartsWith("--title=")) title = args[i].Substring(8);
                else if (args[i] == "--title" && i + 1 < args.Length - 2) title = args[++i];
                else if (args[i].StartsWith("--model=") && model == null) model = args[i].Substring(8);
                else return 4;
            }
            if (String.IsNullOrWhiteSpace(title) && Environment.GetEnvironmentVariable("TJD_FIXTURE_OLD_SIDECAR") != "1") return 4;
            conversation = Guid.NewGuid().ToString();
        } else {
            Guid existing;
            if (command != "send-message" || args.Length != 4 || !Guid.TryParse(args[2], out existing)) return 5;
            conversation = existing.ToString();
        }
        string prompt = args[args.Length - 1];
        Match marker = Regex.Match(prompt, @"^\[TjD-请求:([a-f0-9-]{36})\]\r?\n");
        if (!marker.Success || prompt.Contains("LOCAL-ONLY-SYNTHETIC")) return 6;
        string id = marker.Groups[1].Value;
        string answer = "reply to " + command;
        if (prompt.Contains("授权的 UTF-8 片段都在目录"))
        {
            Match evidence = Regex.Match(prompt, @"授权的 UTF-8 片段都在目录「([^」]+)」");
            if (!evidence.Success) return 7;
            if (prompt.Contains("Verify project evidence directory")) {
                string workspace = Environment.GetEnvironmentVariable("TJD_FIXTURE_WORKSPACE");
                string expected = Path.Combine(workspace, "TjD Requests", id, "evidence");
                if (!String.Equals(Path.GetFullPath(evidence.Groups[1].Value), Path.GetFullPath(expected), StringComparison.OrdinalIgnoreCase)) return 10;
                if (File.ReadAllText(Path.Combine(expected, "R1.index1.txt"), Utf8) != "R1.1") return 11;
            }
            string clip = File.ReadAllText(Path.Combine(evidence.Groups[1].Value, "R1.1.txt"), Utf8);
            if (clip != "LOCAL-ONLY-SYNTHETIC") return 8;
            answer += " with evidence";
        }
        string session = Path.Combine(root, "antigravity", "brain", conversation);
        string binding = Path.Combine(session, "fixture-project.txt");
        if (command == "send-message" && (!File.Exists(binding) || File.ReadAllText(binding) != project)) return 9;
        string directory = Path.Combine(session, ".system_generated", "logs");
        Directory.CreateDirectory(directory);
        if (command == "new-conversation") File.WriteAllText(binding, project);
        string transcript = Path.Combine(directory, "transcript_full.jsonl");
        Append(transcript, new { source = "USER_EXPLICIT", type = "USER_INPUT", status = "DONE",
            content = "<USER_REQUEST>\n" + prompt + "\n</USER_REQUEST>" });
        Append(transcript, new { source = "MODEL", type = "PLANNER_RESPONSE", status = "DONE",
            tool_calls = new[] { new { name = "read_file" } }, content = "intermediate tool preamble" });
        Append(transcript, new { source = "MODEL", type = "PLANNER_RESPONSE", status = "DONE",
            content = answer + "\n[TjD-完成:" + id + "]" });
        Append(Path.Combine(root, "dispatch-" + id + ".jsonl"), new { operation = command, project, conversation, title, model });
        Console.WriteLine(Json.Serialize(new { conversationId = conversation }));
        return 0;
    }
}
