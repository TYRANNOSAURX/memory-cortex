import XCTest
@testable import MemoryCortex

final class AppDestinationTests: XCTestCase {
    func testPrimaryNavigationContainsOnlyPurposefulEverydayDestinations() {
        XCTAssertEqual(AppDestination.allCases, [
            .home,
            .memories,
            .review,
            .cleanup,
        ])
    }

    func testSecondaryRoutesRemainAddressableWithoutAppearingInPrimaryNavigation() {
        XCTAssertEqual(AppDestination.routedCases, [
            .home,
            .memories,
            .review,
            .cleanup,
            .sources,
            .system,
            .privacy,
        ])
        XCTAssertFalse(AppDestination.allCases.contains(.sources))
        XCTAssertFalse(AppDestination.allCases.contains(.system))
        XCTAssertFalse(AppDestination.allCases.contains(.privacy))
    }

    func testReviewDestinationUsesDecisionLanguage() {
        XCTAssertEqual(AppDestination.review.title, "Decisions")
    }
}
