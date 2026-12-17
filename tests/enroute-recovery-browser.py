from pathlib import Path
from tempfile import TemporaryDirectory
from playwright.sync_api import sync_playwright


html = (Path(__file__).resolve().parent.parent / "index.html").read_text(encoding="utf-8")


def section(start, end):
    a = html.index(start)
    return html[a:html.index(end, a)]


code = "\n".join([
    section("    function _tabFieldStateKey_(", "    function _tabCollectFieldState_("),
    section("    function _tabCollectExtraState_(", "    function _hydrateRenderedFlightTab_("),
    section("  function _enrouteDistNm(", "  function _enrouteUpdateOffCourseBanner("),
    section("  function _enrouteSetPosition(", "  // Throttled live position push"),
    section("  function _startGeoFallback(", "      // ============================================================"),
    section("      function _autoLogTick(", "      // ============================================================"),
])

setup = r"""
let activeMission = 'M-1', currentTab = 6, _restoringFlightDraft = false;
const TAB_FIELD_STATE_PREFIX = 'mba_tab_field_state_v2';
window.activeLegFlightId = 'M-1-1';
window.currentBriefingMission = { id:'M-1', legs:[{flightLegId:'M-1-1',logStatus:'DEPARTED'}] };
window.enroute6 = {flightLegId:'M-1-1', missionId:'M-1',
 waypoints:[{fix:'AAA'},{fix:'ONE'},{fix:'TWO'},{fix:'ZZZ'}], passedIndex:0,
 fuel:{LM:40,RM:40}, fuelHistory:[], breadcrumbs:[],
 takeoffRoll:{vrHit:true,vrKts:55,flapSetting:20,distanceAtVrNm:0.1,vrHitAtTs:'2026-01-01T10:00:00Z',saveSent:true},
 autoLog:{enabled:true,state:'AIRBORNE',airborneConfirmed:true,brakesReleaseFired:true,
 airborneFfFired:true,airborneTs:1000,prevGsKts:80,maxGsKtsSinceAirborne:80},
 autoPassTrack:{idx:-1,armed:false},gpsWatchId:null,hideDirectToLine:true};
let tick = 100000;
Date.now = () => tick;
let watchCount = 0, events = 0, watchCallback;
Object.defineProperty(navigator,'geolocation',{value:{
 watchPosition(fn) {watchCount++; watchCallback=fn; return watchCount;}, clearWatch(){} }});
const coords = {AAA:{lat:0,lon:0},ONE:{lat:0,lon:0.1},TWO:{lat:0,lon:0.2},ZZZ:{lat:0,lon:0.3}};
function _lookupFix(fix){return coords[fix];}
function _calculateBearing(){return 90;}
function _enrouteValidLatLon_(a,b){return Number.isFinite(a)&&Number.isFinite(b);}
function _enrouteKtsFrom(speed){return speed;}
function _tabCollectFieldState_(){return {};}
function _writeFlightLocal_(key,val){localStorage.setItem(key,JSON.stringify(val));return true;}
function _flightRecoveryMessage_(m){throw Error(m);}
function _enrouteDiag(){} function _enrouteSetStatus(){} function _enrouteUpdateHeader(){}
function _enrouteRefreshAircraftMarker(){} function _enroutePushBreadcrumb(){} function _enroutePulseGs(){}
function _enrouteUpdateTakeoffRoll_(){} function _enrouteRefreshDirectLayer(){} function _enrouteMaybeRefreshDbLayers(){}
function _debounceRouteRedraw(){} function _enrouteFmtBsbHhmm_(){return '';} function _enrouteMaybePushLivePosition_(){}
function _autoLogUpdateChip(){} function _enrouteActivateLeg1OnDeparture_(){} function _enrouteAutoFFEvent_(){events++;}
function _autoLogFireBrakesRelease(){events++;} function _autoLogFireAirborne(){events++;}
function _autoLogFireLanded(){events++;} function _autoLogFireTouchAndGo(){events++;}
window._refreshRecoveredEnroute_ = function(){};
window.markWaypointPassed = function(idx){if(idx>window.enroute6.passedIndex){window.enroute6.passedIndex=idx;window.enroute6.waypoints[idx].passedAt='10:00';}};
window.sample = function(lon){tick+=5000;watchCallback({coords:{latitude:0,longitude:lon,speed:80}});};
"""

document = "<!doctype html><div id='tab6'></div>"


def ready(page):
    page.goto("https://flight-test.local/")
    page.add_script_tag(content=setup + "\n" + code)


with TemporaryDirectory() as profile, sync_playwright() as playwright:
    exe = r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
    context = playwright.chromium.launch_persistent_context(profile, executable_path=exe, headless=True)
    context.route("https://flight-test.local/**", lambda route: route.fulfill(status=200, content_type="text/html", body=document))
    page = context.pages[0]
    ready(page)
    page.evaluate("_startGeoFallback(); _startGeoFallback();")
    assert page.evaluate("watchCount") == 1
    page.evaluate("sample(0.09); sample(0.10); sample(0.11)")
    assert page.evaluate("window.enroute6.passedIndex") == 1
    page.reload()
    ready(page)
    page.evaluate("_tabRestoreFieldState_(6); _startGeoFallback();")
    assert page.evaluate("window.enroute6.takeoffRoll.vrKts") == 55
    assert page.evaluate("window.enroute6.takeoffRoll.flapSetting") == 20
    assert page.evaluate("window.enroute6.passedIndex") == 1
    page.evaluate("sample(0.19); sample(0.20); sample(0.21)")
    assert page.evaluate("window.enroute6.passedIndex") == 2
    assert page.evaluate("events") == 0
    context.close()
    context = playwright.chromium.launch_persistent_context(profile, executable_path=exe, headless=True)
    context.route("https://flight-test.local/**", lambda route: route.fulfill(status=200, content_type="text/html", body=document))
    page = context.pages[0]
    ready(page)
    page.evaluate("_tabRestoreFieldState_(6); _startGeoFallback(); _startGeoFallback(); sample(0.22)")
    assert page.evaluate("window.enroute6.passedIndex") == 2
    assert page.evaluate("window.enroute6.autoLog.airborneConfirmed")
    assert page.evaluate("watchCount") == 1
    assert page.evaluate("events") == 0
    context.close()

print("Enroute draft, GPS watcher and two-waypoint progression survive refresh and browser restart.")
