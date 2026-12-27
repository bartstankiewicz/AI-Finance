import json
import urllib.error
import urllib.request
import structlog
from config import GET_BOOKS_URL

opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))


class BooksUnavailable(Exception):
    """books-service could not be reached to verify a trade ticket's book"""


class TradeGeneratorBookClient:
    def __init__(self):
        self.books_cache = []
        self.log = structlog.get_logger()

    def get_book(self, book_id):
        """Fetch one book from books-service; returns dict or None if 404, raises BooksUnavailable on transport error"""
        url = f"{GET_BOOKS_URL}/{book_id}"
        try:
            with opener.open(urllib.request.Request(url), timeout=5) as response:
                return json.loads(response.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            if exc.code == 404:
                return None
            raise BooksUnavailable(f"books-service HTTP {exc.code}") from exc
        except (urllib.error.URLError, TimeoutError, ValueError) as exc:
            raise BooksUnavailable(f"books-service unreachable: {exc}") from exc

    def get_books(self):
        """Fetch the list of books from the books-service"""
        try:
            request = urllib.request.Request(GET_BOOKS_URL)
            with opener.open(request, timeout=5) as response:
                body = response.read()
                data = json.loads(body.decode())
                books = data.get("books", [])
                self.books_cache = books
                return books
        except Exception:
            self.log.exception("error_fetching_books")
            return self.books_cache

    def get_book_for_asset_class(self, asset_class):
        """Get a book that matches the given asset class"""
        books = self.get_books()
        matching = []
        for book in books:
            if book.get("expected_asset_class") == asset_class and book.get("is_active", True):
                matching.append(book)
        if not matching:
            self.log.warning("no_matching_book_found", asset_class=asset_class)
            return None
        return matching[0]
