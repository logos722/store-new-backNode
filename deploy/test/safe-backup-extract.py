import importlib.util
import io
import pathlib
import tarfile
import tempfile
import unittest

module_path = pathlib.Path(__file__).resolve().parents[1] / "checks" / "safe-backup-extract.py"
spec = importlib.util.spec_from_file_location("safe_backup_extract", module_path)
extractor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(extractor)


class ExtractionTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="gelion-archive-test-")
        self.root = pathlib.Path(self.temporary.name)
        self.addCleanup(self.temporary.cleanup)

    def archive(self, members):
        target = self.root / "input.tar"
        with tarfile.open(target, "w") as archive:
            for name, kind, value in members:
                member = tarfile.TarInfo(name)
                member.type = kind
                if kind in (tarfile.SYMTYPE, tarfile.LNKTYPE):
                    member.linkname = value
                elif kind == tarfile.REGTYPE:
                    member.size = len(value)
                archive.addfile(member, io.BytesIO(value) if kind == tarfile.REGTYPE else None)
        return target

    def test_repository_preserves_bytes_and_does_not_overwrite(self):
        source = self.archive([("./", tarfile.DIRTYPE, b""), ("./config", tarfile.REGTYPE, b"fixture"),
                               ("./data/ab/pack", tarfile.REGTYPE, b"encrypted bytes")])
        destination = self.root / "repository"
        extractor.extract(source, destination, "repository")
        self.assertEqual((destination / "data/ab/pack").read_bytes(), b"encrypted bytes")
        with self.assertRaises(ValueError):
            extractor.extract(source, destination, "repository")

    def test_files_require_images_and_xml_and_preserve_new_roots(self):
        source = self.archive([(name, tarfile.DIRTYPE, b"") for name in ("images", "xml", "uploads", "media")]
                              + [("images/a.jpg", tarfile.REGTYPE, b"image")])
        destination = self.root / "files"
        extractor.extract(source, destination, "files")
        self.assertEqual((destination / "images/a.jpg").read_bytes(), b"image")
        source = self.archive([("images", tarfile.DIRTYPE, b"")])
        with self.assertRaises(ValueError):
            extractor.extract(source, self.root / "incomplete", "files")

    def test_rejects_escape_links_special_files_and_duplicates_before_writing(self):
        unsafe = [
            [("../outside", tarfile.REGTYPE, b"x")],
            [("/tmp/outside", tarfile.REGTYPE, b"x")],
            [("data/../outside", tarfile.REGTYPE, b"x")],
            [("data\\outside", tarfile.REGTYPE, b"x")],
            [("config", tarfile.SYMTYPE, "/etc/passwd")],
            [("config", tarfile.LNKTYPE, "../outside")],
            [("config", tarfile.FIFOTYPE, b"")],
            [("config", tarfile.REGTYPE, b"a"), ("config", tarfile.REGTYPE, b"b")],
            [("unexpected", tarfile.REGTYPE, b"x")],
        ]
        for index, members in enumerate(unsafe):
            with self.subTest(index=index):
                destination = self.root / f"bad-{index}"
                with self.assertRaises(ValueError):
                    extractor.extract(self.archive(members), destination, "repository")
                self.assertFalse(destination.exists())
        self.assertFalse((self.root.parent / "outside").exists())


if __name__ == "__main__":
    unittest.main()
