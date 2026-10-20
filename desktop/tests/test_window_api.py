import importlib.util
import os
from pathlib import Path
import subprocess
from types import SimpleNamespace
import unittest
from unittest.mock import patch, mock_open

os.environ.setdefault("DESKTOP_CONTROL_TOKEN", "test-only-desktop-token")
spec = importlib.util.spec_from_file_location("window_api", Path(__file__).parents[1] / "window-api.py")
api = importlib.util.module_from_spec(spec)
spec.loader.exec_module(api)

WHATSAPP = "0x00400002 0 web.whatsapp.com.Chromium host Textos - WhatsApp"
PDF = "0x0040000f 0 shared_images_documentos_TEXTOS.pdf.Chromium host External website"
NEW_PDF = "0x00400012 0 shared_images_documentos_TEXTOS.pdf.Chromium host TEXTOS.pdf"


class ReopenTextsTests(unittest.TestCase):
    def test_status_uses_one_window_snapshot_and_one_active_window_query(self):
        lines = "\n".join([WHATSAPP, PDF, "0x00c00002 0 web.whatsapp.com.Chromium host WhatsApp Publi"])
        response = []
        handler = SimpleNamespace(path="/status", authorized=lambda: True,
                                  send_json=lambda status, body: response.append((status, body)))
        def run(command, **_kwargs):
            return SimpleNamespace(stdout=lines if command[0] == "wmctrl" else "_NET_ACTIVE_WINDOW: 0x0040000f")
        with patch.object(api.subprocess, "run", side_effect=run) as commands, patch("builtins.open", mock_open(read_data="0x00c00002")) as tracked:
            api.Handler.do_GET(handler)
        self.assertEqual(commands.call_count, 2)
        self.assertEqual(tracked.call_count, 1)
        self.assertEqual(response[0][1]["active"], "textos")
        self.assertTrue(response[0][1]["available"]["whatsapp2"])

    def test_identifies_pdf_by_class_not_title(self):
        self.assertEqual(api.text_window_ids([WHATSAPP, PDF]), ["0x0040000f"])

    @patch.object(api, "window_snapshot")
    @patch.object(api.subprocess, "run", return_value=SimpleNamespace(stdout="_NET_ACTIVE_WINDOW: 0x00400002"))
    def test_active_service_uses_even_an_empty_supplied_snapshot(self, run, snapshot):
        self.assertIsNone(api.active_service({}))
        snapshot.assert_not_called()
        run.assert_called_once()

    @patch.object(api.os.path, "isfile", return_value=False)
    @patch.object(api.subprocess, "run")
    def test_missing_pdf_does_not_touch_windows(self, run, _isfile):
        with self.assertRaises(api.TextsPdfMissing):
            api.reopen_texts()
        run.assert_not_called()

    @patch.object(api.os.path, "isfile", return_value=True)
    @patch.object(api.os, "access", return_value=True)
    @patch.object(api, "window_lines", side_effect=[[WHATSAPP, PDF], [WHATSAPP, PDF, NEW_PDF]])
    @patch.object(api.subprocess, "run")
    def test_reopens_fixed_pdf_and_only_closes_old_pdf(self, run, _lines, _access, _isfile):
        api.reopen_texts()
        commands = [call.args[0] for call in run.call_args_list]
        self.assertEqual(commands[0], ["chromium", "--user-data-dir=/data/chromium", "--disable-setuid-sandbox", "--app=file:///shared/images/documentos/TEXTOS.pdf"])
        self.assertIn(["wmctrl", "-ic", "0x0040000f"], commands)
        self.assertNotIn(["wmctrl", "-ic", "0x00400002"], commands)
        self.assertIn(["wmctrl", "-ia", "0x00400012"], commands)
        self.assertNotIn("DESKTOP_CONTROL_TOKEN", run.call_args_list[0].kwargs["env"])

    @patch.object(api.os.path, "isfile", return_value=True)
    @patch.object(api.os, "access", return_value=True)
    @patch.object(api, "window_lines", side_effect=[[WHATSAPP], [WHATSAPP, NEW_PDF]])
    @patch.object(api.subprocess, "run")
    def test_closed_pdf_window_can_be_recreated(self, run, _lines, _access, _isfile):
        api.reopen_texts()
        self.assertFalse(any(call.args[0][1:2] == ["-ic"] for call in run.call_args_list))

    @patch.object(api.os.path, "isfile", return_value=True)
    @patch.object(api.os, "access", return_value=True)
    @patch.object(api, "window_lines", return_value=[WHATSAPP, PDF])
    @patch.object(api.subprocess, "run", side_effect=subprocess.TimeoutExpired("chromium", 2))
    def test_launch_failure_preserves_old_windows(self, run, _lines, _access, _isfile):
        with self.assertRaises(subprocess.TimeoutExpired):
            api.reopen_texts()
        self.assertEqual(run.call_count, 1)

    def test_internal_endpoint_requires_token_and_reports_missing_pdf(self):
        response = []
        handler = SimpleNamespace(path="/reopen/textos", authorized=lambda: False,
                                  send_json=lambda status, body: response.append((status, body)))
        with patch.object(api, "reopen_texts") as reopen:
            api.Handler.do_POST(handler)
            reopen.assert_not_called()
        self.assertEqual(response[-1][0], 401)
        handler.authorized = lambda: True
        with patch.object(api, "reopen_texts", side_effect=api.TextsPdfMissing):
            api.Handler.do_POST(handler)
        self.assertEqual(response[-1], (404, {"error": "texts_pdf_missing"}))


if __name__ == "__main__":
    unittest.main()
