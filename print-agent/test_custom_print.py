import json
import struct
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image
import agent
import print_agent


ROOT = Path(__file__).parent
PROFILE = json.loads((ROOT / "config.json").read_text(encoding="utf-8"))


class CustomPrintTests(unittest.TestCase):
    def test_physical_mapping_preserves_pixels_and_dimensions(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "sheet.png"
            img = Image.new("RGB", (1181, 1748), "white")
            img.putpixel((300, 500), (255, 0, 0))
            img.save(source)
            page = print_agent.build_custom_sheet(source, PROFILE)
            x, y = print_agent.custom_paper_origin(PROFILE)
            self.assertAlmostEqual(x, 2.835)
            self.assertAlmostEqual(y, 5.25)
            self.assertEqual(page.size, (print_agent.mm2px(105.67), print_agent.mm2px(158.5)))
            self.assertEqual(page.getpixel((print_agent.mm2px(x) + 300, print_agent.mm2px(y) + 500)), (255, 0, 0))

    def test_rejects_small_printable_area_and_wrong_raster(self):
        with self.assertRaises(ValueError):
            print_agent.custom_paper_origin(print_agent.DEFAULT_CONFIG)
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "bad.png"
            Image.new("RGB", (1000, 1480)).save(source)
            with self.assertRaises(ValueError):
                print_agent.build_custom_sheet(source, PROFILE)

    def test_guide_settings_default_and_override(self):
        self.assertEqual(print_agent.guide({}), {
            "enabled": True, "color": (190, 190, 190), "width_px": 2,
            "inset_enabled": False, "inset_width_mm": 0.0, "inset_height_mm": 0.0
        })
        self.assertEqual(
            print_agent.guide({"guide": {"enabled": False, "color": "#112233", "width_px": 4}}),
            {
                "enabled": False, "color": (17, 34, 51), "width_px": 4,
                "inset_enabled": False, "inset_width_mm": 0.0, "inset_height_mm": 0.0
            }
        )
        self.assertEqual(print_agent.guide({"guide": {"color": "bad"}})["color"], (190, 190, 190))
        self.assertEqual(print_agent.guide({"guide": {"width_px": 0}})["width_px"], 1)

    def test_inset_cut_rect_uses_final_product_size(self):
        settings = print_agent.guide({"guide": {"inset_enabled": True, "inset_width_mm": 54, "inset_height_mm": 86}})
        # 横放：纸面照片约 86×57.3，成品 54×86 需交换宽高，纵向内缩到 54mm。
        self.assertEqual(print_agent.guide_rect((100, 200, 1115, 877), True, settings), (100, 220, 1115, 858))
        # 竖放：宽度内缩到 54mm，高度保持整张。
        self.assertEqual(print_agent.guide_rect((100, 200, 777, 1216), False, settings), (120, 200, 758, 1216))

    def test_capability_requires_physical_profile_and_unscaled_postcard(self):
        cfg = {"lp_options": ["-o", "PageSize=Postcard", "-o", "print-scaling=none"]}
        self.assertIn(agent.CUSTOM_LAYOUT_MODE, agent.supported_layout_modes(cfg))
        self.assertNotIn(agent.CUSTOM_LAYOUT_MODE, agent.supported_layout_modes({"lp_options": ["-o", "media=A4"]}))

    def test_remaining_copies_only_and_acknowledged_progress(self):
        job = {"jobId": 3, "copies": 4, "completedCopies": 2, "attempt": 2}
        cfg = {"lp_options": ["-o", "PageSize=Postcard", "-o", "print-scaling=none"]}
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, "compose_layout") as compose, patch.object(agent, "request") as request, patch.object(agent, "submit_to_cups", return_value="cp1500-1") as submit, patch.object(agent, "wait_cups_job"):
            count = agent.print_custom_job(cfg, job, [Path("sheet.png")], Path(directory))
            self.assertEqual(count, 2)
            self.assertEqual(submit.call_count, 2)
            self.assertEqual(compose.call_args.args[-1], "custom-sheet")
            self.assertEqual([call.args[3]["completedCopies"] for call in request.call_args_list], [2, 3, 3, 4])

    def test_progress_failure_stops_before_next_sheet(self):
        job = {"jobId": 3, "copies": 3, "completedCopies": 0, "attempt": 1}
        cfg = {"lp_options": ["-o", "PageSize=Postcard", "-o", "print-scaling=none"]}
        with tempfile.TemporaryDirectory() as directory, patch.object(agent, "compose_layout"), patch.object(agent, "request", side_effect=[{}, RuntimeError("network lost")]), patch.object(agent, "submit_to_cups", return_value="cp1500-1") as submit, patch.object(agent, "wait_cups_job"):
            with self.assertRaises(RuntimeError):
                agent.print_custom_job(cfg, job, [Path("sheet.png")], Path(directory))
            self.assertEqual(submit.call_count, 1)

    def test_query_printer_reads_cups_ipp_reasons(self):
        body = (
            b"\x01\x01\x00\x00\x00\x00\x00\x01"
            + b"\x04"
            + agent._attr(0x23, "printer-state", struct.pack(">i", 5))
            + agent._attr(0x44, "printer-state-reasons", b"media-empty-error")
            + b"\x03"
        )

        class FakeResponse:
            def __init__(self, data):
                self.data = data

            def read(self):
                return self.data

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with patch.object(agent.urllib.request, "urlopen", return_value=FakeResponse(body)), patch.object(agent, "printer_connected", return_value=True):
            self.assertEqual(agent.query_printer({"printer_name": "cp1500"}), ("stopped", ["media-empty-error"]))

    def test_stopped_queue_recovers_after_cooldown(self):
        calls = []

        def fake_run(cmd, timeout=30):
            calls.append(cmd)
            return subprocess.CompletedProcess(cmd, 0, "", "")

        cfg = {"printer_name": "cp1500", "auto_recover_queue": True, "queue_recover_interval_sec": 180}
        with patch.object(agent, "printer_connected", return_value=True), patch.object(agent, "run", side_effect=fake_run):
            agent._queue_recovery_at = 0
            self.assertTrue(agent.maybe_recover_queue(cfg, "stopped"))
            self.assertFalse(agent.maybe_recover_queue(cfg, "stopped"))
        self.assertEqual(calls[0], ["cupsenable", "cp1500"])

    def test_54x86_cards_auto_rotate_to_two_landscape_pieces(self):
        p = dict(print_agent.DEFAULT_PROFILE)
        p.update({
            "sheet_width_mm": 105.67,
            "sheet_height_mm": 158.5,
            "piece_width_mm": 54.0,
            "piece_height_mm": 86.0,
            "gap_mm": 0.0,
            "print_x0_mm": 1.835,
            "print_x1_mm": 103.835,
            "print_y0_mm": 4.25,
            "print_y1_mm": 154.25,
            "piece_orientation": "auto",
        })
        layout = print_agent.layout_capacity(p)
        self.assertEqual(layout["orientation"], "landscape")
        self.assertTrue(layout["rotate"])
        self.assertEqual(layout["capacity"], 2)
        self.assertEqual(print_agent.layout_capacity({**p, "piece_orientation": "portrait"})["capacity"], 1)

        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "card.png"
            Image.new("RGB", (1000, 1593), "white").save(source)
            piece = print_agent.fit_piece(source, 86.0, 54.0, p, rotate=True)
            self.assertEqual(piece.size, (1016, 638))

    def test_portrait_grid_keeps_51x100_cards_side_by_side(self):
        p = dict(print_agent.DEFAULT_PROFILE)
        p.update({
            "sheet_width_mm": 105.67,
            "sheet_height_mm": 158.5,
            "piece_width_mm": 51.0,
            "piece_height_mm": 100.0,
            "gap_mm": 0.0,
            "print_x0_mm": 1.835,
            "print_x1_mm": 103.835,
            "print_y0_mm": 4.25,
            "print_y1_mm": 154.25,
            "piece_orientation": "auto",
        })
        layout = print_agent.layout_capacity(p)
        self.assertEqual(layout["orientation"], "portrait")
        self.assertEqual(layout["capacity"], 2)

        grid = print_agent.portrait_grid(2, layout, 102.0, 150.0, 0.0)
        self.assertEqual((grid["cols"], grid["rows"]), (2, 1))
        self.assertEqual(round(grid["cell_w"], 1), 51.0)
        self.assertEqual(round(grid["cell_h"], 1), 150.0)

    def test_portrait_grid_keeps_51x75_cards_stacked(self):
        p = dict(print_agent.DEFAULT_PROFILE)
        p.update({
            "sheet_width_mm": 105.67,
            "sheet_height_mm": 158.5,
            "piece_width_mm": 51.0,
            "piece_height_mm": 75.0,
            "gap_mm": 0.0,
            "print_x0_mm": 1.835,
            "print_x1_mm": 103.835,
            "print_y0_mm": 4.25,
            "print_y1_mm": 154.25,
            "piece_orientation": "auto",
        })
        layout = print_agent.layout_capacity(p)
        grid = print_agent.portrait_grid(2, layout, 102.0, 150.0, 0.0)
        self.assertEqual((grid["cols"], grid["rows"]), (1, 2))

    def test_server_sheet_pages_submit_directly_without_local_layout(self):
        job = {"jobId": 9, "layoutMode": "2up", "sheetMode": agent.SERVER_SHEET_MODE, "attempt": 1}
        pages = [Path("page-1.jpg"), Path("page-2.jpg")]
        with patch.object(agent, "compose_layout") as compose, patch.object(agent, "submit_to_cups", return_value="queue-1") as submit, patch.object(agent, "wait_cups_job"):
            count = agent.print_server_sheet_job({}, job, pages)
        self.assertEqual(count, 2)
        self.assertEqual([call.args[1] for call in submit.call_args_list], pages)
        compose.assert_not_called()

    def test_server_sheet_custom_prints_remaining_copies_with_progress(self):
        job = {"jobId": 10, "layoutMode": agent.CUSTOM_LAYOUT_MODE, "sheetMode": agent.SERVER_SHEET_MODE,
               "copies": 3, "completedCopies": 1, "attempt": 2}
        with patch.object(agent, "compose_layout") as compose, patch.object(agent, "request") as request, patch.object(agent, "submit_to_cups", return_value="queue-1") as submit, patch.object(agent, "wait_cups_job"):
            count = agent.print_server_sheet_job({}, job, [Path("page-1.jpg")])
        self.assertEqual(count, 2)
        self.assertEqual(submit.call_count, 2)
        compose.assert_not_called()
        self.assertEqual([call.args[3]["completedCopies"] for call in request.call_args_list], [1, 2, 2, 3])


if __name__ == "__main__":
    unittest.main()
