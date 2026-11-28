# Test cases: Kana by Kavya (foreverfrontend-sigma.vercel.app)

Written BEFORE testing. `public` cases type no credentials. `credentialed` cases use values from `testdata.local.json` and are run by the tester/owner.

Login matrix: 4 cases (L01-L04). Sign-up matrix: 8 cases (S01-S08). Home page after login: H01-H05 (items listed, images, network status codes, console, speed, fit, accessibility).

| ID | Priority | Mode | Title |
|---|---|---|---|
| TC-001 | P1 | public | Login page loads without errors |
| TC-002 | P2 | public | Login page loads fast |
| TC-003 | P1 | public | Empty login submit does not log the user in |
| TC-004 | P2 | public | Malformed email is rejected at login |
| TC-005 | P2 | public | Switch between Login and Sign Up forms |
| TC-006 | P1 | public | Protected pages redirect to login when logged out |
| TC-007 | P2 | public | Page fits desktop, tablet and mobile windows |
| TC-008 | P3 | public | Basic accessibility (labels, alt text, lang, title) |
| TC-009 | P2 | public | Security headers present |
| TC-010 | P1 | public | Product list API returns data quickly |
| TC-011 | P3 | public | Public pages load (About, Contact) |
| L01 | P1 | credentialed | Login: valid email + valid password -> home |
| L02 | P1 | credentialed | Login: WRONG email + valid password is rejected |
| L03 | P1 | credentialed | Login: valid email + WRONG password is rejected |
| L04 | P1 | credentialed | Login: WRONG email + WRONG password is rejected |
| S01 | P1 | credentialed | Sign up: all fields valid -> account created |
| S02 | P1 | credentialed | Sign up: invalid Name is rejected |
| S03 | P1 | credentialed | Sign up: invalid Email is rejected |
| S04 | P1 | credentialed | Sign up: invalid Password is rejected |
| S05 | P1 | credentialed | Sign up: invalid Name + Email is rejected |
| S06 | P1 | credentialed | Sign up: invalid Name + Password is rejected |
| S07 | P1 | credentialed | Sign up: invalid Email + Password is rejected |
| S08 | P1 | credentialed | Sign up: invalid Name + Email + Password is rejected |
| H01 | P1 | credentialed | Home page lists its items and images load |
| H02 | P1 | credentialed | Home page network calls recorded (status codes) |
| H03 | P1 | credentialed | Home page console checked for errors |
| H04 | P2 | credentialed | Home page loads fast after login |
| H05 | P2 | credentialed | Home page fits desktop, tablet and mobile and passes the accessibility smoke check |
| C01 | P1 | credentialed | Collection loads products from the API |
| C02 | P1 | credentialed | Open a product and add it to the cart |
| C03 | P1 | credentialed | Cart shows items and checkout opens |
| C04 | P1 | credentialed | Checkout accepts a valid address |
| C05 | P1 | credentialed | Pay with Razorpay TEST mode |
| C06 | P1 | credentialed | Placed order appears under Orders |

## TC-001 Login page loads without errors
- Area: Auth/UI | Priority: P1 | Mode: public
- Preconditions: None
- Steps:
  1. Open /login
  2. Check console and network
- Expected: HTTP 200, page renders, no console errors, no failed requests
- Automated by: `route-load:/login, console-clean:/login, network-clean:/login`

## TC-002 Login page loads fast
- Area: Performance | Priority: P2 | Mode: public
- Preconditions: Cold cache
- Steps:
  1. Open /login
  2. Read load time and size
- Expected: Load under 3 s and under 3 MB
- Automated by: `perf-load:/login`

## TC-003 Empty login submit does not log the user in
- Area: Auth/Validation | Priority: P1 | Mode: public
- Preconditions: Logged out
- Steps:
  1. Open /login
  2. Leave both fields empty
  3. Click Sign In
- Expected: Stays on /login with validation feedback
- Automated by: `tc:TC-003`

## TC-004 Malformed email is rejected at login
- Area: Auth/Validation | Priority: P2 | Mode: public
- Preconditions: Logged out
- Steps:
  1. Open /login
  2. Type 'not-an-email' as email
  3. Click Sign In
- Expected: Stays on /login
- Automated by: `tc:TC-004`

## TC-005 Switch between Login and Sign Up forms
- Area: Auth/Navigation | Priority: P2 | Mode: public
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Check Name/Email/Password and Sign Up
  3. Click Login Here
- Expected: Forms switch correctly
- Automated by: `tc:TC-005`

## TC-006 Protected pages redirect to login when logged out
- Area: Auth/Security | Priority: P1 | Mode: public
- Preconditions: Logged out
- Steps:
  1. Open /collection, /cart, /orders
- Expected: Each redirects to /login
- Automated by: `tc:TC-006`

## TC-007 Page fits desktop, tablet and mobile windows
- Area: UI/Responsive | Priority: P2 | Mode: public
- Preconditions: None
- Steps:
  1. Open /login at desktop, 768 and 375 px
- Expected: No horizontal scrolling at any size
- Automated by: `responsive-overflow:, responsive-overflow-desktop:, responsive-overflow-tablet:`

## TC-008 Basic accessibility (labels, alt text, lang, title)
- Area: UI/Accessibility | Priority: P3 | Mode: public
- Preconditions: None
- Steps:
  1. Inspect form controls and images
- Expected: Inputs labelled; lang and title present
- Automated by: `a11y-smoke:/login`

## TC-009 Security headers present
- Area: Security | Priority: P2 | Mode: public
- Preconditions: None
- Steps:
  1. Read response headers of /
- Expected: CSP, X-Frame-Options, nosniff, Referrer-Policy present
- Automated by: `security-header:`

## TC-010 Product list API returns data quickly
- Area: API/Data | Priority: P1 | Mode: public
- Preconditions: None
- Steps:
  1. GET /api/product/list
- Expected: HTTP 200, success:true, under 3 s
- Automated by: `api:product list loads, api-latency:product list loads`

## TC-011 Public pages load (About, Contact)
- Area: Navigation | Priority: P3 | Mode: public
- Preconditions: Logged out
- Steps:
  1. Open /about and /contact
- Expected: Load or redirect consistently, no errors
- Automated by: `route-load:/about, route-load:/contact, console-clean:/about, console-clean:/contact`

## L01 Login: valid email + valid password -> home
- Area: Login matrix | Priority: P1 | Mode: credentialed
- Preconditions: Account exists
- Steps:
  1. Enter valid email and password
  2. Click Sign In
- Expected: Leaves /login and reaches the shop
- Automated by: `tc:L01`

## L02 Login: WRONG email + valid password is rejected
- Area: Login matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Enter unknown email and valid password
  2. Click Sign In
- Expected: Rejected: stays on /login with feedback
- Automated by: `tc:L02`

## L03 Login: valid email + WRONG password is rejected
- Area: Login matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Enter valid email and wrong password
  2. Click Sign In
- Expected: Rejected: stays on /login with feedback
- Automated by: `tc:L03`

## L04 Login: WRONG email + WRONG password is rejected
- Area: Login matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Enter unknown email and wrong password
  2. Click Sign In
- Expected: Rejected: stays on /login with feedback
- Automated by: `tc:L04`

## S01 Sign up: all fields valid -> account created
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (VVV: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Account created and user leaves /login
- Automated by: `tc:S01`

## S02 Sign up: invalid Name is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (XVV: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S02`

## S03 Sign up: invalid Email is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (VXV: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S03`

## S04 Sign up: invalid Password is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (VVX: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S04`

## S05 Sign up: invalid Name + Email is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (XXV: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S05`

## S06 Sign up: invalid Name + Password is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (XVX: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S06`

## S07 Sign up: invalid Email + Password is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (VXX: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S07`

## S08 Sign up: invalid Name + Email + Password is rejected
- Area: Sign-up matrix | Priority: P1 | Mode: credentialed
- Preconditions: Logged out
- Steps:
  1. Click Create Account
  2. Fill Name/Email/Password (XXX: V=valid, X=invalid)
  3. Click Sign Up
- Expected: Rejected: stays on /login, no account created, feedback shown
- Automated by: `tc:S08`

## H01 Home page lists its items and images load
- Area: Home | Priority: P1 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. Open /
  2. Count product cards
  3. Check images
- Expected: At least one product listed; no broken images
- Automated by: `tc:H01`

## H02 Home page network calls recorded (status codes)
- Area: Home | Priority: P1 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. Open /
  2. Switch to the Network view and capture
- Expected: All calls 2xx/3xx; any failed call recorded with status
- Automated by: `tc:H02, network-clean:/ (logged in), workflow-network:`

## H03 Home page console checked for errors
- Area: Home | Priority: P1 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. Open /
  2. Switch to the Console view and capture
- Expected: No console errors; any error copied into the report
- Automated by: `tc:H03, console-clean:/ (logged in), workflow-console:`

## H04 Home page loads fast after login
- Area: Home | Priority: P2 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. After login open /
  2. Read load time and transferred size
- Expected: Load under 3 s and under 3 MB
- Automated by: `perf-load:/ (logged in)`

## H05 Home page fits desktop, tablet and mobile and passes the accessibility smoke check
- Area: Home | Priority: P2 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. Open /
  2. Resize to desktop, 768 px and 375 px
  3. Inspect labels, alt text, lang, title
- Expected: No horizontal scrolling; basic accessibility attributes present
- Automated by: `responsive-overflow-desktop:/ (logged in), responsive-overflow-tablet:/ (logged in), responsive-overflow:/ (logged in), a11y-smoke:/ (logged in)`

## C01 Collection loads products from the API
- Area: Catalogue | Priority: P1 | Mode: credentialed
- Preconditions: Logged in
- Steps:
  1. Open /collection
- Expected: Product grid appears; API returns HTTP 200 with data
- Automated by: `tc:C01`

## C02 Open a product and add it to the cart
- Area: Cart | Priority: P1 | Mode: credentialed
- Preconditions: Products load
- Steps:
  1. Open first product
  2. Click ADD TO CART
- Expected: Cart count increases
- Automated by: `tc:C02`

## C03 Cart shows items and checkout opens
- Area: Cart | Priority: P1 | Mode: credentialed
- Preconditions: Item in cart
- Steps:
  1. Open /cart
  2. Click PROCEED TO CHECKOUT
- Expected: Items and total shown; checkout opens
- Automated by: `tc:C03`

## C04 Checkout accepts a valid address
- Area: Checkout | Priority: P1 | Mode: credentialed
- Preconditions: At checkout
- Steps:
  1. Fill the address fields
- Expected: Fields accept values; no validation errors
- Automated by: `tc:C04`

## C05 Pay with Razorpay TEST mode
- Area: Payment | Priority: P1 | Mode: credentialed
- Preconditions: Razorpay test keys active
- Steps:
  1. Select Razorpay
  2. PLACE ORDER
  3. Enter test card
  4. Pay
- Expected: Test payment succeeds
- Automated by: `tc:C05`

## C06 Placed order appears under Orders
- Area: Orders | Priority: P1 | Mode: credentialed
- Preconditions: Order placed
- Steps:
  1. Open /orders
- Expected: New order listed
- Automated by: `tc:C06`
