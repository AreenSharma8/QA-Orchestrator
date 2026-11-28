// Demo shop: client-side cart in localStorage. SEEDED BUG (unless /api/config says fixed): total adds shipping twice.
window.demoShop = {
  cart() { try { return JSON.parse(localStorage.getItem("demo_cart") || "[]"); } catch (e) { return []; } },
  save(c) { localStorage.setItem("demo_cart", JSON.stringify(c)); this.badge(); },
  badge() { var n = this.cart().reduce(function (s, i) { return s + i.qty; }, 0); var b = document.getElementById("cart-count"); if (b) b.textContent = String(n); },
  money(v) { return "₹ " + v.toFixed(2); },
  header() {
    var h = document.createElement("header");
    h.innerHTML = '<nav><a href="/">Home</a> | <a href="/shop">Shop</a> | <a href="/orders">Orders</a> | <a href="/cart" aria-label="cart">Cart <span id="cart-count">0</span></a></nav>';
    document.body.prepend(h); this.badge();
  },
};
